// The colors of a VM that Apple's Virtualization.framework runs (macOS, and Linux with Rosetta).
//
// noVNC asks every VNC server for its pixels as red, green, blue. Apple's server ignores that and
// always sends blue, green, red, so red and blue change places on the way to the screen. The mouse
// pointer comes the other way round for every server, and noVNC reads it right.

/** Makes a noVNC connection show the pictures of Apple's VNC server in their own colors. */
export function appleColors(rfb) {
  const display = rfb._display;
  const { blitImage, fillRect } = display;
  // fromQueue: noVNC draws something it kept for a moment, which was put right when it came in
  display.blitImage = function (x, y, width, height, arr, offset, fromQueue) {
    if (fromQueue) return blitImage.call(this, x, y, width, height, arr, offset, fromQueue);
    const px = arr.slice(offset, offset + width * height * 4);
    for (let i = 0; i < px.length; i += 4) { const blue = px[i]; px[i] = px[i + 2]; px[i + 2] = blue; }
    return blitImage.call(this, x, y, width, height, px, 0, fromQueue);
  };
  display.fillRect = function (x, y, width, height, color, fromQueue) {
    return fillRect.call(this, x, y, width, height, fromQueue ? color : [color[2], color[1], color[0]], fromQueue);
  };
}
