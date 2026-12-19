import fs from 'node:fs';
import path from 'node:path';
import {
  probeInstalledRuntimes,
  type ProbedTool,
} from '@meowdeploy/runtime-manager';
import { assertPathWithinBase } from '@meowdeploy/shared';

export type DetectedFramework =
  | 'nextjs'
  | 'nuxt'
  | 'sveltekit'
  | 'nestjs'
  | 'vite'
  | 'react-cra'
  | 'fastify'
  | 'express'
  | 'hono'
  | 'koa'
  | 'nodejs'
  | 'bun'
  | 'deno'
  | 'go'
  | 'rust'
  | 'java-maven'
  | 'java-gradle'
  | 'python-fastapi'
  | 'python-flask'
  | 'python-django'
  | 'python'
  | 'php'
  | 'static'
  | 'unknown';

export type DetectedRuntime =
  | 'node'
  | 'bun'
  | 'deno'
  | 'go'
  | 'rust'
  | 'java'
  | 'python'
  | 'php'
  | 'static'
  | 'unknown';

export type DetectedAppType = 'static' | 'server' | 'worker';

export interface DetectionCompatibility {
  status: 'AVAILABLE' | 'UNSUPPORTED' | 'MISSING_RUNTIME';
  requiredBinary: string | null;
  detectedVersion: string | null;
  reason: string;
}

export interface DetectionResult {
  framework: DetectedFramework;
  appType: DetectedAppType;
  runtime: DetectedRuntime;
  packageManager: string | null;
  lockfile: string | null;
  rootDirectory: string;
  installCommand: string[] | null;
  buildCommand: string[] | null;
  startCommand: string[] | null;
  outputDirectory: string | null;
  confidence: 'high' | 'medium' | 'low';
  evidence: string[];
  warnings: string[];
  compatibility: DetectionCompatibility;
}

export interface DetectApplicationOptions {
  rootDirectory?: string;
  probedTools?: Record<string, ProbedTool>;
  managedRuntimeName?: string | null;
}

const MAX_MANIFEST_BYTES = 512 * 1024;

function existsInDir(baseDir: string, relPath: string): boolean {
  try {
    const candidate = assertPathWithinBase(baseDir, path.join(baseDir, relPath));
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

function readTextSafely(baseDir: string, relPath: string): string | null {
  try {
    const candidate = assertPathWithinBase(baseDir, path.join(baseDir, relPath));
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MANIFEST_BYTES) {
      return null;
    }
    return fs.readFileSync(candidate, 'utf8');
  } catch {
    return null;
  }
}

interface PackageJsonShape {
  name?: string;
  main?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  packageManager?: string;
}

function detectJsPackageManager(dir: string, pkg: PackageJsonShape | null): {
  pm: 'npm' | 'pnpm' | 'yarn' | 'bun';
  lockfile: string | null;
  installCommand: string[];
  runArgs: (script: string) => string[];
} {
  if (existsInDir(dir, 'pnpm-lock.yaml')) {
    return {
      pm: 'pnpm',
      lockfile: 'pnpm-lock.yaml',
      installCommand: ['pnpm', 'install', '--frozen-lockfile'],
      runArgs: (s) => ['pnpm', 'run', s],
    };
  }
  if (existsInDir(dir, 'yarn.lock')) {
    return {
      pm: 'yarn',
      lockfile: 'yarn.lock',
      installCommand: ['yarn', 'install', '--frozen-lockfile'],
      runArgs: (s) => ['yarn', 'run', s],
    };
  }
  if (existsInDir(dir, 'bun.lock')) {
    return {
      pm: 'bun',
      lockfile: 'bun.lock',
      installCommand: ['bun', 'install', '--frozen-lockfile'],
      runArgs: (s) => ['bun', 'run', s],
    };
  }
  if (existsInDir(dir, 'bun.lockb')) {
    return {
      pm: 'bun',
      lockfile: 'bun.lockb',
      installCommand: ['bun', 'install', '--frozen-lockfile'],
      runArgs: (s) => ['bun', 'run', s],
    };
  }
  if (existsInDir(dir, 'package-lock.json')) {
    return {
      pm: 'npm',
      lockfile: 'package-lock.json',
      installCommand: ['npm', 'ci'],
      runArgs: (s) => ['npm', 'run', s],
    };
  }
  if (existsInDir(dir, 'npm-shrinkwrap.json')) {
    return {
      pm: 'npm',
      lockfile: 'npm-shrinkwrap.json',
      installCommand: ['npm', 'ci'],
      runArgs: (s) => ['npm', 'run', s],
    };
  }

  const declared = pkg?.packageManager?.split('@')[0];
  if (declared === 'pnpm') {
    return { pm: 'pnpm', lockfile: null, installCommand: ['pnpm', 'install'], runArgs: (s) => ['pnpm', 'run', s] };
  }
  if (declared === 'yarn') {
    return { pm: 'yarn', lockfile: null, installCommand: ['yarn', 'install'], runArgs: (s) => ['yarn', 'run', s] };
  }
  if (declared === 'bun') {
    return { pm: 'bun', lockfile: null, installCommand: ['bun', 'install'], runArgs: (s) => ['bun', 'run', s] };
  }

  return {
    pm: 'npm',
    lockfile: null,
    installCommand: ['npm', 'install'],
    runArgs: (s) => ['npm', 'run', s],
  };
}

function checkToolCompatibility(
  requiredBinary: string | null,
  tools: Record<string, ProbedTool>,
  managedRuntimeName?: string | null,
): DetectionCompatibility {
  if (!requiredBinary) {
    return {
      status: 'AVAILABLE',
      requiredBinary: null,
      detectedVersion: null,
      reason: 'No build runtime required (static files).',
    };
  }
  const tool = tools[requiredBinary];
  if (tool?.available) {
    return {
      status: 'AVAILABLE',
      requiredBinary,
      detectedVersion: tool.version,
      reason: `Detected '${requiredBinary}' ${tool.version ?? ''} on host.`,
    };
  }
  if (
    managedRuntimeName &&
    ((managedRuntimeName === 'node' && requiredBinary === 'node') ||
      managedRuntimeName === requiredBinary)
  ) {
    return {
      status: 'AVAILABLE',
      requiredBinary,
      detectedVersion: null,
      reason: `Using pinned managed runtime '${managedRuntimeName}'.`,
    };
  }
  return {
    status: 'MISSING_RUNTIME',
    requiredBinary,
    detectedVersion: null,
    reason: `Required runtime/tool '${requiredBinary}' is not available on this host.`,
  };
}

export async function detectApplication(
  sourceDir: string,
  options: DetectApplicationOptions = {},
): Promise<DetectionResult> {
  const relRoot = (options.rootDirectory ?? '.').trim() || '.';
  const workDir = assertPathWithinBase(sourceDir, path.resolve(sourceDir, relRoot));
  const normalizedRoot = path.relative(path.resolve(sourceDir), workDir) || '.';
  const tools = options.probedTools ?? (await probeInstalledRuntimes());

  const evidence: string[] = [];
  const warnings: string[] = [];

  // 1. Node.js / JS / TS ecosystem (specific -> generic)
  const pkgRaw = readTextSafely(workDir, 'package.json');
  if (pkgRaw) {
    let pkg: PackageJsonShape | null = null;
    try {
      pkg = JSON.parse(pkgRaw) as PackageJsonShape;
    } catch {
      warnings.push('Found package.json but it could not be parsed as valid JSON.');
    }

    if (pkg) {
      evidence.push('package.json');
      const deps: Record<string, string> = {
        ...(pkg.dependencies ?? {}),
        ...(pkg.devDependencies ?? {}),
      };
      const scripts = pkg.scripts ?? {};
      const pmInfo = detectJsPackageManager(workDir, pkg);
      if (pmInfo.lockfile) evidence.push(pmInfo.lockfile);
      else warnings.push(`No lockfile found; falling back to '${pmInfo.installCommand.join(' ')}'.`);

      const buildCmd = scripts.build ? pmInfo.runArgs('build') : null;
      const startCmd = scripts.start
        ? pmInfo.runArgs('start')
        : pkg.main
          ? [pmInfo.pm === 'bun' ? 'bun' : 'node', pkg.main]
          : null;

      const runtimeName: DetectedRuntime = pmInfo.pm === 'bun' ? 'bun' : 'node';
      const requiredBin = pmInfo.pm === 'npm' ? 'npm' : pmInfo.pm;

      if (deps.next) {
        evidence.push('dependency: next');
        return {
          framework: 'nextjs',
          appType: 'server',
          runtime: runtimeName,
          packageManager: pmInfo.pm,
          lockfile: pmInfo.lockfile,
          rootDirectory: normalizedRoot,
          installCommand: pmInfo.installCommand,
          buildCommand: buildCmd ?? ['npx', 'next', 'build'],
          startCommand: startCmd ?? ['npx', 'next', 'start'],
          outputDirectory: '.next',
          confidence: 'high',
          evidence,
          warnings,
          compatibility: checkToolCompatibility(requiredBin, tools, options.managedRuntimeName),
        };
      }
      if (deps.nuxt) {
        evidence.push('dependency: nuxt');
        return {
          framework: 'nuxt',
          appType: 'server',
          runtime: runtimeName,
          packageManager: pmInfo.pm,
          lockfile: pmInfo.lockfile,
          rootDirectory: normalizedRoot,
          installCommand: pmInfo.installCommand,
          buildCommand: buildCmd ?? ['npx', 'nuxt', 'build'],
          startCommand: startCmd ?? ['node', '.output/server/index.mjs'],
          outputDirectory: '.output',
          confidence: 'high',
          evidence,
          warnings,
          compatibility: checkToolCompatibility(requiredBin, tools, options.managedRuntimeName),
        };
      }
      if (deps['@sveltejs/kit']) {
        evidence.push('dependency: @sveltejs/kit');
        const isStatic = Boolean(deps['@sveltejs/adapter-static']);
        return {
          framework: 'sveltekit',
          appType: isStatic ? 'static' : 'server',
          runtime: runtimeName,
          packageManager: pmInfo.pm,
          lockfile: pmInfo.lockfile,
          rootDirectory: normalizedRoot,
          installCommand: pmInfo.installCommand,
          buildCommand: buildCmd ?? pmInfo.runArgs('build'),
          startCommand: isStatic ? null : (startCmd ?? ['node', 'build']),
          outputDirectory: 'build',
          confidence: 'high',
          evidence,
          warnings,
          compatibility: checkToolCompatibility(requiredBin, tools, options.managedRuntimeName),
        };
      }
      if (deps['@nestjs/core']) {
        evidence.push('dependency: @nestjs/core');
        return {
          framework: 'nestjs',
          appType: 'server',
          runtime: runtimeName,
          packageManager: pmInfo.pm,
          lockfile: pmInfo.lockfile,
          rootDirectory: normalizedRoot,
          installCommand: pmInfo.installCommand,
          buildCommand: buildCmd ?? pmInfo.runArgs('build'),
          startCommand: startCmd ?? ['node', 'dist/main.js'],
          outputDirectory: 'dist',
          confidence: 'high',
          evidence,
          warnings,
          compatibility: checkToolCompatibility(requiredBin, tools, options.managedRuntimeName),
        };
      }
      if (deps.vite) {
        evidence.push('dependency: vite');
        return {
          framework: 'vite',
          appType: 'static',
          runtime: runtimeName,
          packageManager: pmInfo.pm,
          lockfile: pmInfo.lockfile,
          rootDirectory: normalizedRoot,
          installCommand: pmInfo.installCommand,
          buildCommand: buildCmd ?? ['npx', 'vite', 'build'],
          startCommand: null,
          outputDirectory: 'dist',
          confidence: 'high',
          evidence,
          warnings,
          compatibility: checkToolCompatibility(requiredBin, tools, options.managedRuntimeName),
        };
      }
      if (deps['react-scripts']) {
        evidence.push('dependency: react-scripts');
        return {
          framework: 'react-cra',
          appType: 'static',
          runtime: runtimeName,
          packageManager: pmInfo.pm,
          lockfile: pmInfo.lockfile,
          rootDirectory: normalizedRoot,
          installCommand: pmInfo.installCommand,
          buildCommand: buildCmd ?? ['npx', 'react-scripts', 'build'],
          startCommand: null,
          outputDirectory: 'build',
          confidence: 'high',
          evidence,
          warnings,
          compatibility: checkToolCompatibility(requiredBin, tools, options.managedRuntimeName),
        };
      }

      const framework: DetectedFramework = deps.fastify
        ? 'fastify'
        : deps.express
          ? 'express'
          : deps.hono
            ? 'hono'
            : deps.koa
              ? 'koa'
              : pmInfo.pm === 'bun'
                ? 'bun'
                : 'nodejs';
      if (framework !== 'nodejs' && framework !== 'bun') {
        evidence.push(`dependency: ${framework}`);
      }

      const isStaticOnly = !startCmd && Boolean(buildCmd) && existsInDir(workDir, 'index.html');
      return {
        framework,
        appType: isStaticOnly ? 'static' : 'server',
        runtime: runtimeName,
        packageManager: pmInfo.pm,
        lockfile: pmInfo.lockfile,
        rootDirectory: normalizedRoot,
        installCommand: pmInfo.installCommand,
        buildCommand: buildCmd,
        startCommand: isStaticOnly ? null : startCmd,
        outputDirectory: isStaticOnly ? 'dist' : null,
        confidence: framework === 'nodejs' ? 'medium' : 'high',
        evidence,
        warnings,
        compatibility: checkToolCompatibility(requiredBin, tools, options.managedRuntimeName),
      };
    }
  }

  // 2. Deno
  if (existsInDir(workDir, 'deno.json') || existsInDir(workDir, 'deno.jsonc')) {
    const manifest = existsInDir(workDir, 'deno.json') ? 'deno.json' : 'deno.jsonc';
    evidence.push(manifest);
    return {
      framework: 'deno',
      appType: 'server',
      runtime: 'deno',
      packageManager: 'deno',
      lockfile: existsInDir(workDir, 'deno.lock') ? 'deno.lock' : null,
      rootDirectory: normalizedRoot,
      installCommand: null,
      buildCommand: null,
      startCommand: ['deno', 'task', 'start'],
      outputDirectory: null,
      confidence: 'high',
      evidence,
      warnings,
      compatibility: checkToolCompatibility('deno', tools, options.managedRuntimeName),
    };
  }

  // 3. Go
  if (existsInDir(workDir, 'go.mod')) {
    evidence.push('go.mod');
    const lockfile = existsInDir(workDir, 'go.sum') ? 'go.sum' : null;
    if (lockfile) evidence.push(lockfile);
    return {
      framework: 'go',
      appType: 'server',
      runtime: 'go',
      packageManager: 'go',
      lockfile,
      rootDirectory: normalizedRoot,
      installCommand: ['go', 'mod', 'download'],
      buildCommand: ['go', 'build', '-o', 'dist/app', '.'],
      startCommand: ['./dist/app'],
      outputDirectory: 'dist',
      confidence: 'high',
      evidence,
      warnings,
      compatibility: checkToolCompatibility('go', tools, options.managedRuntimeName),
    };
  }

  // 4. Rust
  if (existsInDir(workDir, 'Cargo.toml')) {
    evidence.push('Cargo.toml');
    const lockfile = existsInDir(workDir, 'Cargo.lock') ? 'Cargo.lock' : null;
    if (lockfile) evidence.push(lockfile);
    return {
      framework: 'rust',
      appType: 'server',
      runtime: 'rust',
      packageManager: 'cargo',
      lockfile,
      rootDirectory: normalizedRoot,
      installCommand: null,
      buildCommand: ['cargo', 'build', '--release', ...(lockfile ? ['--locked'] : [])],
      startCommand: null,
      outputDirectory: 'target/release',
      confidence: 'high',
      evidence,
      warnings: [...warnings, 'Set startCommand to the compiled binary inside target/release/.'],
      compatibility: checkToolCompatibility('cargo', tools, options.managedRuntimeName),
    };
  }

  // 5. Java (Maven / Gradle)
  if (existsInDir(workDir, 'pom.xml')) {
    evidence.push('pom.xml');
    return {
      framework: 'java-maven',
      appType: 'server',
      runtime: 'java',
      packageManager: 'maven',
      lockfile: null,
      rootDirectory: normalizedRoot,
      installCommand: null,
      buildCommand: ['mvn', '-B', 'package', '-DskipTests'],
      startCommand: null,
      outputDirectory: 'target',
      confidence: 'high',
      evidence,
      warnings: [...warnings, 'Set startCommand to run the packaged JAR in target/.'],
      compatibility: checkToolCompatibility('java', tools, options.managedRuntimeName),
    };
  }
  if (existsInDir(workDir, 'build.gradle') || existsInDir(workDir, 'build.gradle.kts')) {
    const manifest = existsInDir(workDir, 'build.gradle') ? 'build.gradle' : 'build.gradle.kts';
    evidence.push(manifest);
    const hasWrapper = existsInDir(workDir, 'gradlew');
    return {
      framework: 'java-gradle',
      appType: 'server',
      runtime: 'java',
      packageManager: 'gradle',
      lockfile: null,
      rootDirectory: normalizedRoot,
      installCommand: null,
      buildCommand: [hasWrapper ? './gradlew' : 'gradle', 'build', '-x', 'test'],
      startCommand: null,
      outputDirectory: 'build/libs',
      confidence: 'high',
      evidence,
      warnings: [...warnings, 'Set startCommand to run the packaged JAR in build/libs/.'],
      compatibility: checkToolCompatibility('java', tools, options.managedRuntimeName),
    };
  }

  // 6. Python
  const pyproject = readTextSafely(workDir, 'pyproject.toml');
  const requirements = readTextSafely(workDir, 'requirements.txt');
  const hasManagePy = existsInDir(workDir, 'manage.py');
  if (pyproject || requirements || hasManagePy || existsInDir(workDir, 'Pipfile')) {
    const combined = `${pyproject ?? ''}\n${requirements ?? ''}`.toLowerCase();
    if (pyproject) evidence.push('pyproject.toml');
    if (requirements) evidence.push('requirements.txt');
    if (hasManagePy) evidence.push('manage.py');

    const lockfile = existsInDir(workDir, 'uv.lock')
      ? 'uv.lock'
      : existsInDir(workDir, 'poetry.lock')
        ? 'poetry.lock'
        : existsInDir(workDir, 'Pipfile.lock')
          ? 'Pipfile.lock'
          : requirements
            ? 'requirements.txt'
            : null;

    const framework: DetectedFramework = hasManagePy || combined.includes('django')
      ? 'python-django'
      : combined.includes('fastapi')
        ? 'python-fastapi'
        : combined.includes('flask')
          ? 'python-flask'
          : 'python';

    const pm = lockfile === 'uv.lock' ? 'uv' : lockfile === 'poetry.lock' ? 'poetry' : 'pip3';
    const installCommand =
      pm === 'uv'
        ? ['uv', 'sync', '--frozen']
        : pm === 'poetry'
          ? ['poetry', 'install', '--no-interaction']
          : requirements
            ? ['pip3', 'install', '--no-input', '-r', 'requirements.txt']
            : null;

    return {
      framework,
      appType: 'server',
      runtime: 'python',
      packageManager: pm,
      lockfile,
      rootDirectory: normalizedRoot,
      installCommand,
      buildCommand: null,
      startCommand:
        framework === 'python-django'
          ? ['python3', 'manage.py', 'runserver', '0.0.0.0:8000']
          : null,
      outputDirectory: null,
      confidence: framework === 'python' ? 'medium' : 'high',
      evidence,
      warnings,
      compatibility: checkToolCompatibility(
        pm === 'pip3' ? 'pip3' : 'python3',
        tools,
        options.managedRuntimeName,
      ),
    };
  }

  // 7. PHP
  if (existsInDir(workDir, 'composer.json') || existsInDir(workDir, 'index.php')) {
    if (existsInDir(workDir, 'composer.json')) evidence.push('composer.json');
    if (existsInDir(workDir, 'index.php')) evidence.push('index.php');
    const lockfile = existsInDir(workDir, 'composer.lock') ? 'composer.lock' : null;
    if (lockfile) evidence.push(lockfile);
    return {
      framework: 'php',
      appType: 'server',
      runtime: 'php',
      packageManager: existsInDir(workDir, 'composer.json') ? 'composer' : null,
      lockfile,
      rootDirectory: normalizedRoot,
      installCommand: existsInDir(workDir, 'composer.json')
        ? ['composer', 'install', '--no-interaction', '--no-dev']
        : null,
      buildCommand: null,
      startCommand: null,
      outputDirectory: null,
      confidence: 'high',
      evidence,
      warnings,
      compatibility: checkToolCompatibility('php', tools, options.managedRuntimeName),
    };
  }

  // 8. Pure static site
  if (existsInDir(workDir, 'index.html')) {
    evidence.push('index.html');
    return {
      framework: 'static',
      appType: 'static',
      runtime: 'static',
      packageManager: null,
      lockfile: null,
      rootDirectory: normalizedRoot,
      installCommand: null,
      buildCommand: null,
      startCommand: null,
      outputDirectory: '.',
      confidence: 'high',
      evidence,
      warnings,
      compatibility: checkToolCompatibility(null, tools),
    };
  }

  return {
    framework: 'unknown',
    appType: 'server',
    runtime: 'unknown',
    packageManager: null,
    lockfile: null,
    rootDirectory: normalizedRoot,
    installCommand: null,
    buildCommand: null,
    startCommand: null,
    outputDirectory: null,
    confidence: 'low',
    evidence,
    warnings: [...warnings, 'Could not automatically detect application type; specify commands manually.'],
    compatibility: {
      status: 'UNSUPPORTED',
      requiredBinary: null,
      detectedVersion: null,
      reason: 'No recognized application manifest found.',
    },
  };
}
