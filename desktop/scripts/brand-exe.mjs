import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brand, version } from './branding.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const electronDist = path.join(desktopRoot, 'node_modules', 'electron', 'dist');
const srcExe = path.join(electronDist, 'electron.exe');
const dstExe = path.join(electronDist, 'neko.exe');
const resourcesAppDir = path.join(electronDist, 'resources', 'app');

async function main() {
  // 1. 创建 resources/app 入口，使 neko.exe 无需命令行参数即可直接启动应用
  await fs.mkdir(resourcesAppDir, { recursive: true });
  await fs.writeFile(
    path.join(resourcesAppDir, 'package.json'),
    JSON.stringify(
      {
        name: 'neko-relay-studio',
        productName: 'Neko Relay Studio',
        version,
        type: 'module',
        main: 'boot.mjs'
      },
      null,
      2
    ),
    'utf8'
  );
  await fs.writeFile(
    path.join(resourcesAppDir, 'boot.mjs'),
    "import '../../../../../main.mjs';\n",
    'utf8'
  );

  // 2. 生成带有 Neko 图标和版本信息的桌面启动程序。
  const staged = path.join(desktopRoot, `neko-build-${process.pid}.exe`);
  try {
    await brand(srcExe, staged);
    await fs.rename(staged, dstExe);
  } finally {
    await fs.rm(staged, { force: true });
  }
  console.log('✅ Branded standalone executable ready:', dstExe);
}

main().catch((err) => {
  console.error('❌ Failed to brand executable:', err);
  process.exit(1);
});
