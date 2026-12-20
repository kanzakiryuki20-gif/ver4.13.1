// Đóng gói Cloud Function. Mã trong ../server dùng @anthropic-ai/sdk và jose: cho esbuild tìm
// các gói này trong functions/node_modules (nodePaths), nên chỉ cần `npm install` trong functions/
// là build được, không phụ thuộc node_modules ở thư mục gốc. Chạy được cả trên Windows.
const path = require('path');
require('esbuild').build({
  entryPoints: [path.join(__dirname, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: path.join(__dirname, 'lib/index.js'),
  external: ['firebase-functions', 'firebase-admin'],
  nodePaths: [path.join(__dirname, 'node_modules')],
  logLevel: 'info',
}).catch(() => process.exit(1));
