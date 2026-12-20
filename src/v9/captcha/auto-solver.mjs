import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { FatrisError } from '../errors.mjs';
import { ensureDir, sleep } from '../util.mjs';
import { extensionForMime } from './parse.mjs';

/**
 * v1.11.0: 验证码自动识别引擎（设置里只有一个开关 CAPTCHA_AUTO_SOLVE）。
 *
 * 不再要求用户自己配置识别命令。脚本在首次遇到验证码时自动准备求解器（只需一次）：
 *   1) ddddocr（Python，专门针对验证码训练的 OCR，准确率高）—— 主引擎
 *      自动寻找 python3/python/py；缺失时尝试用系统包管理器安装 python3-pip；然后用国内 pip 镜像
 *      `pip install --target <solverDir>/pydeps ddddocr` 安装到脚本目录，并生成 <solverDir>/solver.py。
 *   2) tesseract.js（Node 纯 JS/WASM OCR）—— 兜底引擎（python 不可用或 ddddocr 安装失败时）
 *      用国内 npm 镜像 `npm install --prefix <solverDir> tesseract.js` 安装，并生成 <solverDir>/solver.cjs。
 * 已安装的求解器直接复用；也可以在 <solverDir>/solver.cjs 放置自定义脚本(测试/高级用法)。
 *
 * 求解器只读取验证码临时图片并输出一行答案；临时图片用完即删，答案不写入日志。
 */

export const SOLVER_DIR_NAME = 'captcha-solver';
const PYPI_MIRRORS = ['https://pypi.tuna.tsinghua.edu.cn/simple', 'https://mirrors.aliyun.com/pypi/simple/', 'https://pypi.org/simple'];
const NPM_MIRRORS = ['https://registry.npmmirror.com', 'https://mirrors.huaweicloud.com/repository/npm/', 'https://mirrors.cloud.tencent.com/npm/'];

const SOLVER_PY = String.raw`#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# FTS captcha auto solver (ddddocr) - 由脚本自动生成/安装；只读取图片并输出一行答案
import sys, io

def to_png_bytes(im):
    buf = io.BytesIO()
    im.save(buf, format='PNG')
    return buf.getvalue()

def main():
    if len(sys.argv) < 2:
        sys.stderr.write('usage: solver.py <image>\n')
        return 2
    if sys.argv[1] == '--selftest':
        import ddddocr  # noqa: F401
        sys.stdout.write('OK\n')
        return 0
    try:
        data = open(sys.argv[1], 'rb').read()
    except Exception as e:
        sys.stderr.write('read image failed: %s\n' % e)
        return 2
    try:
        import ddddocr
    except Exception as e:
        sys.stderr.write('ddddocr not available: %s\n' % e)
        return 3
    ocr = ddddocr.DdddOcr(show_ad=False)
    cands = []
    def classify(buf):
        try:
            s = (ocr.classification(buf) or '').strip()
            s = ''.join(ch for ch in s if ch.isalnum())
            if s:
                cands.append(s)
        except Exception:
            pass
    classify(data)
    # 用 Pillow 做几种轻量预处理再识别，多数投票提升复杂图片的准确率(缺少 Pillow 或失败时自动跳过)
    try:
        from PIL import Image, ImageOps
        im = Image.open(io.BytesIO(data))
        g = ImageOps.grayscale(im)
        w, h = g.size
        if max(w, h) < 400:
            g = g.resize((w * 2, h * 2))
        classify(to_png_bytes(g))
        th = g.point(lambda p: 255 if p > 140 else 0)
        classify(to_png_bytes(th))
        inv = ImageOps.invert(g)
        classify(to_png_bytes(inv))
    except Exception:
        pass
    if not cands:
        sys.stderr.write('empty answer\n')
        return 4
    best = max(cands, key=lambda x: (cands.count(x), -cands.index(x)))
    sys.stdout.write(best + '\n')
    return 0

if __name__ == '__main__':
    sys.exit(main())
`;

const SOLVER_CJS = String.raw`#!/usr/bin/env node
// FTS captcha auto solver (tesseract.js 兜底引擎) - 由脚本自动生成/安装；只读取图片并输出一行答案
'use strict';
const fs = require('fs');
const path = require('path');
function findLangDir() {
  // 优先使用 @tesseract.js-data/eng 本地训练数据(离线可用)；找不到则交给 tesseract.js 默认行为
  try {
    const pkg = require.resolve('@tesseract.js-data/eng/package.json', { paths: [__dirname] });
    const base = path.dirname(pkg);
    const stack = [base];
    while (stack.length) {
      const dir = stack.pop();
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
      for (const ent of ents) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) stack.push(full);
        else if (/^eng\.traineddata(\.gz)?$/.test(ent.name)) return { langPath: dir, file: ent.name };
      }
    }
  } catch (e) { }
  return null;
}
async function main() {
  if (process.argv[2] === '--selftest') {
    require('tesseract.js');
    process.stdout.write('OK\n');
    return 0;
  }
  const image = process.argv[2];
  if (!image) { process.stderr.write('usage: solver.cjs <image>\n'); return 2; }
  const { createWorker, createScheduler, createWorker: cw } = require('tesseract.js');
  const buf = fs.readFileSync(image);
  const found = findLangDir();
  const baseOpts = { cachePath: path.join(__dirname, '.tess-cache'), gzip: true };
  if (found) baseOpts.langPath = found.langPath;
  const variants = [];
  try {
    const { PNG } = (() => { try { return require('pngjs'); } catch (e) { return {}; } })();
    variants.push(buf);   // 原图
    if (PNG) {
      const png = PNG.sync ? PNG.sync.read(buf) : null;
      if (png) {
        // 放大 2x + 灰度 + 二值化 两个变体，多数投票提升准确率
        const W = png.width * 2, H = png.height * 2;
        const gray = new PNG({ width: W, height: H });
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const sx = Math.floor(x / 2), sy = Math.floor(y / 2);
          const i = (sy * png.width + sx) * 4;
          const g = Math.round(0.299 * png.data[i] + 0.587 * png.data[i + 1] + 0.114 * png.data[i + 2]);
          const j = (y * W + x) * 4;
          gray.data[j] = gray.data[j + 1] = gray.data[j + 2] = g; gray.data[j + 3] = 255;
        }
        variants.push(PNG.sync.write(gray));
        const bin = new PNG({ width: W, height: H });
        for (let k = 0; k < W * H; k++) {
          const g = gray.data[k * 4];
          const v = g > 140 ? 255 : 0;
          bin.data[k * 4] = bin.data[k * 4 + 1] = bin.data[k * 4 + 2] = v; bin.data[k * 4 + 3] = 255;
        }
        variants.push(PNG.sync.write(bin));
      }
    }
  } catch (e) { /* 只用原图 */ }
  const cands = [];
  for (const v of variants) {
    try {
      const worker = await createWorker('eng', 1, Object.assign({}, baseOpts));
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
        tessedit_pageseg_mode: '7',
      });
      const { data } = await worker.recognize(v);
      await worker.terminate();
      const s = String((data && data.text) || '').replace(/[^A-Za-z0-9]/g, '');
      if (s) cands.push(s);
    } catch (e) { /* 尝试下一个变体 */ }
  }
  if (!cands.length) { process.stderr.write('empty answer\n'); return 4; }
  let best = cands[0], bestN = 0;
  for (const c of cands) { const n = cands.filter(x => x === c).length; if (n > bestN) { bestN = n; best = c; } }
  process.stdout.write(best + '\n');
  return 0;
}
main().then(code => process.exit(code || 0)).catch(err => { process.stderr.write(String((err && err.message) || err) + '\n'); process.exit(1); });
`;

function defaultRun(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8', timeout: opts.timeoutMs || 120000, windowsHide: true,
    env: Object.assign({}, process.env, opts.env || {}),
    cwd: opts.cwd || undefined,
  });
  return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), error: r.error ? String(r.error.message || r.error) : null };
}

function findPython(run, env) {
  const cands = process.platform === 'win32'
    ? [['py', ['-3']], ['python', []], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (const [cmd, prefix] of cands) {
    try {
      const r = run(cmd, [...prefix, '-c', 'import sys;print(sys.version_info[0])'], { timeoutMs: 15000, env });
      if (r && r.status === 0 && String(r.stdout || '').trim().split(/\s+/).pop() === '3') return { cmd, prefix };
    } catch (e) { /* try next */ }
  }
  return null;
}

function tryInstallPython(logger) {
  if (process.platform === 'win32') return false;
  const attempts = [];
  const run = (cmd, args) => { try { return spawnSync(cmd, args, { encoding: 'utf8', timeout: 300000, windowsHide: true }); } catch (e) { return { status: -1 }; } };
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const sudo = isRoot ? [] : ['sudo', '-n'];
  const has = c => { const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [c], { encoding: 'utf8' }); return r.status === 0; };
  const termux = Boolean(process.env.PREFIX && String(process.env.PREFIX).includes('com.termux'));
  if (termux && has('pkg')) {
    attempts.push(['pkg', ['update', '-y']], ['pkg', ['install', '-y', 'python']]);
  } else if (has('apt-get')) {
    attempts.push([...sudo, 'apt-get', ['update']], [...sudo, 'apt-get', ['install', '-y', 'python3', 'python3-pip']]);
  } else if (has('dnf')) {
    attempts.push([...sudo, 'dnf', ['install', '-y', 'python3', 'python3-pip']]);
  } else if (has('yum')) {
    attempts.push([...sudo, 'yum', ['install', '-y', 'python3', 'python3-pip']]);
  } else if (has('pacman')) {
    attempts.push([...sudo, 'pacman', ['-Sy', '--noconfirm', 'python', 'python-pip']]);
  } else if (has('apk')) {
    attempts.push([...sudo, 'apk', ['add', 'python3', 'py3-pip']]);
  }
  for (const [cmd, args] of attempts) {
    try {
      logger?.info?.('captcha_python_install', `未找到 Python，尝试自动安装: ${cmd} ${args.join(' ')}`);
      const r = run(cmd, args);
      if (r && r.status === 0 && findPython(defaultRun)) return true;
    } catch (e) { /* best effort */ }
  }
  return Boolean(findPython(defaultRun));
}

function writeSolverFiles(solverDir) {
  ensureDir(solverDir);
  fs.writeFileSync(path.join(solverDir, 'solver.py'), SOLVER_PY, { mode: 0o644 });
  fs.writeFileSync(path.join(solverDir, 'solver.cjs'), SOLVER_CJS, { mode: 0o644 });
}

/**
 * Ensure an auto captcha solver exists under solverDir. Returns a descriptor:
 *   { kind: 'ddddocr'|'tesseract'|'custom', command, args, env, solverDir }
 * Injectable `run`/`installNpm`/`installPip` for tests.
 */
export function ensureCaptchaSolver({
  solverDir,
  logger = null,
  run = defaultRun,
  env = process.env,
  platform = process.platform,
  npmMirrors = NPM_MIRRORS,
  pypiMirrors = PYPI_MIRRORS,
  allowInstall = true,
} = {}) {
  if (!solverDir) throw new FatrisError('CAPTCHA_SOLVER_DIR_MISSING', '缺少验证码求解器目录');
  const dir = path.resolve(solverDir);
  const pyDeps = path.join(dir, 'pydeps');
  const pyFile = path.join(dir, 'solver.py');
  const cjsFile = path.join(dir, 'solver.cjs');
  const marker = path.join(dir, 'installed.json');
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(marker, 'utf8')) || {}; } catch (e) { meta = {}; }
  const envWithDeps = { PYTHONPATH: pyDeps + (env.PYTHONPATH ? path.delimiter + env.PYTHONPATH : ''), PYTHONIOENCODING: 'utf-8' };

  // 0) 已存在可用的求解器(测试或上次安装)直接复用
  if (fs.existsSync(cjsFile)) {
    // 自定义/已安装的 Node 求解器文件: 直接使用(存在即可，调用失败会在 solve 中体现)
    if (meta.kind === 'tesseract' || fs.existsSync(path.join(dir, 'node_modules', 'tesseract.js')) || meta.kind === 'custom') {
      return { kind: meta.kind === 'tesseract' ? 'tesseract' : 'custom', command: process.execPath, args: [cjsFile], env: {}, solverDir: dir };
    }
  }
  const py = findPython(run, env);
  if (py && fs.existsSync(pyFile)) {
    const chk = run(py.cmd, [...py.prefix, pyFile, '--selftest'], { timeoutMs: 30000, env: envWithDeps });
    if (chk && chk.status === 0) {
      return { kind: 'ddddocr', command: py.cmd, args: [...py.prefix, pyFile], env: envWithDeps, solverDir: dir };
    }
  }
  // 兼容: solver.cjs 存在但无 marker(例如模型/测试夹具直接放置)
  if (fs.existsSync(cjsFile)) {
    return { kind: 'custom', command: process.execPath, args: [cjsFile], env: {}, solverDir: dir };
  }
  if (!allowInstall) {
    throw new FatrisError('CAPTCHA_SOLVER_UNAVAILABLE', '验证码自动识别求解器尚未安装，且当前禁止自动安装(allowInstall=false)');
  }

  ensureDir(dir);
  writeSolverFiles(dir);

  // 1) 主引擎: ddddocr (Python)
  let pyNow = py;
  if (!pyNow) {
    try { if (tryInstallPython(logger)) pyNow = findPython(run, env); } catch (e) { pyNow = null; }
  }
  if (pyNow) {
    for (const mirror of pypiMirrors) {
      logger?.info?.('captcha_solver_install', `正在自动安装验证码识别引擎 ddddocr（pip 镜像 ${mirror}），首次约需 1~3 分钟…`);
      const pipArgs = [...pyNow.prefix, '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--quiet', '--target', pyDeps, 'ddddocr', '-i', mirror];
      let r = null;
      try { r = run(pyNow.cmd, pipArgs, { timeoutMs: 600000, env }); } catch (e) { r = null; }
      if (!r || r.status !== 0) {
        // 某些环境没有 pip 模块: 尝试 ensurepip
        try { run(pyNow.cmd, [...pyNow.prefix, '-m', 'ensurepip', '--upgrade'], { timeoutMs: 120000, env }); r = run(pyNow.cmd, pipArgs, { timeoutMs: 600000, env }); } catch (e) { }
      }
      const chk = run(pyNow.cmd, [...pyNow.prefix, pyFile, '--selftest'], { timeoutMs: 60000, env: envWithDeps });
      if (chk && chk.status === 0) {
        try { fs.writeFileSync(marker, JSON.stringify({ kind: 'ddddocr', installedAt: new Date().toISOString() }, null, 2)); } catch (e) { }
        logger?.info?.('captcha_solver_ready', '验证码识别引擎 ddddocr 已安装并就绪');
        return { kind: 'ddddocr', command: pyNow.cmd, args: [...pyNow.prefix, pyFile], env: envWithDeps, solverDir: dir };
      }
      logger?.warn?.('captcha_solver_install_failed', `ddddocr 安装失败(pip 镜像 ${mirror})，尝试下一个镜像/兜底引擎`);
    }
  } else {
    logger?.warn?.('captcha_solver_python_missing', '未找到可用的 Python 3，改用 Node 兜底识别引擎 tesseract.js');
  }

  // 2) 兜底引擎: tesseract.js (Node 纯 JS/WASM)
  if (platform !== 'win32' || true) {
    const npmCmd = platform === 'win32' ? 'npm.cmd' : 'npm';
    for (const reg of npmMirrors) {
      logger?.info?.('captcha_solver_install', `正在自动安装验证码兜底识别引擎 tesseract.js（npm 镜像 ${reg}）…`);
      try {
        const r = run(npmCmd, ['install', '--prefix', dir, '--registry', reg, '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error', 'tesseract.js'], { timeoutMs: 600000, cwd: dir });
        if (r && r.status === 0) {
          const chk = run(process.execPath, [cjsFile, '--selftest'], { timeoutMs: 60000, cwd: dir });
          if (chk && chk.status === 0) {
            try { fs.writeFileSync(marker, JSON.stringify({ kind: 'tesseract', installedAt: new Date().toISOString() }, null, 2)); } catch (e) { }
            logger?.info?.('captcha_solver_ready', '验证码识别兜底引擎 tesseract.js 已安装并就绪');
            return { kind: 'tesseract', command: process.execPath, args: [cjsFile], env: {}, solverDir: dir };
          }
        }
      } catch (e) { /* try next mirror */ }
    }
  }
  throw new FatrisError('CAPTCHA_SOLVER_UNAVAILABLE', '验证码自动识别引擎安装失败(ddddocr 与 tesseract.js 均不可用)；已暂停该账号，稍后重试或检查网络');
}

function runSolverProcess(solver, imageFile, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(solver.command, [...(solver.args || []), imageFile], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        env: Object.assign({}, process.env, solver.env || {}),
        cwd: solver.solverDir || undefined,
      });
    } catch (err) {
      reject(new FatrisError('CAPTCHA_SOLVER_FAILED', `无法启动验证码求解器：${err.message}`, { cause: err }));
      return;
    }
    let stdout = '', stderr = '', settled = false;
    const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { } finish(reject, new FatrisError('CAPTCHA_SOLVER_TIMEOUT', `验证码求解器超时（${timeoutMs}ms）`)); }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', d => { stdout += d.toString('utf8'); if (stdout.length > 4096) stdout = stdout.slice(0, 4096); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); if (stderr.length > 2048) stderr = stderr.slice(0, 2048); });
    child.on('error', err => finish(reject, new FatrisError('CAPTCHA_SOLVER_FAILED', `验证码求解器启动失败：${err.message}`, { cause: err })));
    child.on('close', code => {
      if (code === 0) finish(resolve, stdout);
      else finish(reject, new FatrisError('CAPTCHA_SOLVER_FAILED', `验证码求解器退出码 ${code}${stderr ? '：' + stderr.trim().slice(0, 160) : ''}`, { details: { exitCode: code } }));
    });
  });
}

function writeTempImage(challenge, solverDir) {
  const tmpDir = path.join(solverDir, 'tmp');
  ensureDir(tmpDir);
  const file = path.join(tmpDir, `captcha-${crypto.randomBytes(8).toString('hex')}.${extensionForMime(challenge.mimeType || 'image/png')}`);
  fs.writeFileSync(file, challenge.imageBytes, { mode: 0o600 });
  return file;
}

export function normalizeSolverAnswer(raw) {
  const lines = String(raw || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const answer = (lines[lines.length - 1] || '').replace(/\s+/g, '');
  if (!answer) throw new FatrisError('CAPTCHA_SOLVER_EMPTY', '验证码识别器没有输出答案');
  if (answer.length > 100) throw new FatrisError('CAPTCHA_ANSWER_INVALID', '验证码识别输出过长');
  return answer;
}

/** Create the auto captcha strategy used by the engine (no user-provided command required). */
export function createAutoStrategy({ solverDir, logger = null, timeoutMs = 60000, ensureFn = ensureCaptchaSolver, solveImpl = runSolverProcess, ...ensureOpts } = {}) {
  return {
    name: 'auto',
    async solve({ challenge }) {
      let solver = null;
      try {
        solver = ensureFn({ solverDir, logger, ...ensureOpts });
      } catch (err) {
        if (err && err.code) throw err;
        throw new FatrisError('CAPTCHA_SOLVER_UNAVAILABLE', `验证码求解器准备失败：${err && err.message || err}`, { cause: err });
      }
      const file = writeTempImage(challenge, solverDir || solver.solverDir);
      try {
        const out = await solveImpl(solver, file, timeoutMs);
        const answer = normalizeSolverAnswer(out);
        logger?.info?.('captcha_auto_solved', '验证码自动识别完成', { engine: solver.kind, answerLength: answer.length });
        return { captchaId: challenge.captchaId, captchaAnswer: answer };
      } finally {
        try { fs.rmSync(file, { force: true }); } catch (e) { }
      }
    },
  };
}

export const _test = { findPython, writeSolverFiles, SOLVER_PY, SOLVER_CJS, normalizeSolverAnswer, runSolverProcess, writeTempImage };
