import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Use the application's installed Sharp to compare exact RGBA values after decoding. */
export async function comparePng(designPath, actualPath, diffPath) {
  const require = createRequire(resolve(process.cwd(), 'package.json'));
  const sharp = require('sharp');
  const decode = (path) =>
    sharp(path, { limitInputPixels: 20_000_000 })
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  const [design, actual] = await Promise.all([decode(designPath), decode(actualPath)]);
  const { width, height } = design.info;
  if (actual.info.width !== width || actual.info.height !== height) {
    throw new Error(
      '图像尺寸不一致：设计 ' +
        width +
        '×' +
        height +
        '，实测 ' +
        actual.info.width +
        '×' +
        actual.info.height,
    );
  }

  let changedPixels = 0;
  const diff = Buffer.alloc(design.data.length);
  for (let offset = 0; offset < diff.length; offset += 4) {
    const same =
      design.data[offset] === actual.data[offset] &&
      design.data[offset + 1] === actual.data[offset + 1] &&
      design.data[offset + 2] === actual.data[offset + 2] &&
      design.data[offset + 3] === actual.data[offset + 3];
    if (!same) changedPixels++;
    const backdrop = Math.floor(
      (design.data[offset] + design.data[offset + 1] + design.data[offset + 2]) / 3,
    );
    diff[offset] = same ? backdrop : 255;
    diff[offset + 1] = same ? backdrop : 0;
    diff[offset + 2] = same ? backdrop : 114;
    diff[offset + 3] = 255;
  }

  const output = await sharp(diff, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
  await writeFile(diffPath, output, { flag: 'wx' });
  return {
    width,
    height,
    changedPixels,
    totalPixels: width * height,
    changedRatio: changedPixels / (width * height),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [design, actual, diff] = process.argv.slice(2);
  if (!design || !actual || !diff) {
    console.error('用法：node compare-png.mjs 设计.png 实测.png 差异.png');
    process.exitCode = 2;
  } else {
    try {
      const result = await comparePng(design, actual, diff);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.changedPixels === 0 ? 0 : 1;
    } catch (error) {
      console.error(error.message);
      process.exitCode = 2;
    }
  }
}
