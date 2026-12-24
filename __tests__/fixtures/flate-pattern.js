// The picture inside the raw-pixel (/FlateDecode) fixtures, shared by the generator that
// writes them and the test that checks what comes out. Gradients for the predictors to
// work on, and a 32px checkerboard so a misaligned row or a wrong channel count is
// nowhere near it.
function flatePattern(width, height, channels) {
  const out = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const check = ((x >> 5) + (y >> 5)) & 1;
      const px = [
        Math.round((x / (width - 1)) * 255),
        Math.round((y / (height - 1)) * 255),
        check ? 210 : 40,
      ];
      const o = (y * width + x) * channels;
      if (channels === 1) out[o] = check ? 200 : Math.round(((x + y) / (width + height - 2)) * 150);
      else for (let c = 0; c < channels; c++) out[o + c] = px[c];
    }
  }
  return out;
}

module.exports = { flatePattern };
