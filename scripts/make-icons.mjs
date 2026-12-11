// 生成圆角图标（应用 + 托盘）。用法：node scripts/make-icons.mjs
import { createRequire } from 'node:module'

const require = createRequire(new URL('../package.json', import.meta.url))
const sharp = require('sharp')

const SRC = 'build/icon-square.png'
const SIZE = 1024
const RADIUS = 229 // macOS 风格约 22.4%

const mask = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">
     <rect x="0" y="0" width="${SIZE}" height="${SIZE}" rx="${RADIUS}" ry="${RADIUS}" fill="#000"/>
   </svg>`,
)

await sharp(SRC)
  .resize(SIZE, SIZE) // 原图 1104×1104，先归一化再裁圆角
  .ensureAlpha()
  .composite([{ input: mask, blend: 'dest-in' }])
  .png()
  .toFile('build/icon.png')

await sharp('build/icon.png').resize(512, 512).png().toFile('build/icon-512.png')
await sharp('build/icon.png').resize(64, 64).png().toFile('build/tray.png')
await sharp('build/icon.png').resize(32, 32).png().toFile('build/tray-32.png')

console.log('已生成 build/{icon.png,icon-512.png,tray.png,tray-32.png}')
