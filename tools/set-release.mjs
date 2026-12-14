import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = process.argv[2];
if (!/^1\.\d+\.\d+$/.test(version ?? '')) throw new Error('Usage: node tools/set-release.mjs 1.x.y');
for (const name of ['package.json', 'package-lock.json']) {
  const file = path.join(root, name);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.version = version;
  if (data.packages?.['']) data.packages[''].version = version;
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}
writeFileSync(path.join(root, 'src/version.ts'), `/** Application release version; transport contracts are versioned separately. */\nexport const VERSION = '${version}';\n`);
writeFileSync(path.join(root, 'deploy/linux/release.env'), `# Release images. The QQ client stays fixed; only the bridge build changes.\nDUSKFOX_FOX_IMAGE=duskfox-app:${version}\nDUSKFOX_QQ_IMAGE=duskfox-qq:3.2.32-52194-bridge-${version}\n`);
for (const name of ['Dockerfile.fox', 'Dockerfile.qq']) {
  const file = path.join(root, 'deploy/linux', name);
  writeFileSync(file, readFileSync(file, 'utf8').replace(/ARG DUSKFOX_BUILD_VERSION=.+/g, `ARG DUSKFOX_BUILD_VERSION=${version}`));
}
const compose = path.join(root, 'deploy/linux/compose.yaml');
writeFileSync(compose, readFileSync(compose, 'utf8')
  .replace(/image:.*duskfox-qq:.*$/m, `image: \${DUSKFOX_QQ_IMAGE:-duskfox-qq:3.2.32-52194-bridge-${version}}`)
  .replace(/image:.*duskfox-app:.*$/m, `image: \${DUSKFOX_FOX_IMAGE:-duskfox-app:${version}}`));

for (const [name, pattern, replacement] of [
  ['README.md', /当前源码发布版本：\*\*\d+\.\d+\.\d+\*\*/, `当前源码发布版本：**${version}**`],
  ['docs/feature-gap.md', /当前版本 \d+\.\d+\.\d+。/, `当前版本 ${version}。`],
  ['deploy/linux/README.md', /部署与升级（\d+\.\d+\.\d+）/, `部署与升级（${version}）`],
]) {
  const file = path.join(root, name);
  writeFileSync(file, readFileSync(file, 'utf8').replace(pattern, replacement));
}
