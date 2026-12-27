'use strict';
const MARGIN = 8;

/** Puts the panel next to the tray icon and always fully on screen, wherever the taskbar is. */
function placePanel(tray, panel, workArea) {
  const clamp = (v, min, max) => Math.max(min, Math.min(v, max));
  const centre = { x: tray.x + tray.width / 2, y: tray.y + tray.height / 2 };
  const right = workArea.x + workArea.width - panel.width - MARGIN;
  const bottom = workArea.y + workArea.height - panel.height - MARGIN;
  return {
    x: Math.round(clamp(centre.x - panel.width / 2, workArea.x + MARGIN, right)),
    y: Math.round(centre.y < workArea.y + workArea.height / 2 ? workArea.y + MARGIN : bottom),
  };
}

module.exports = { placePanel };
