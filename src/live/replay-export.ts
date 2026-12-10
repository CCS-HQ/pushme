import fs from 'node:fs/promises';
import path from 'node:path';
import type { BoundingBox } from '../types.js';
import { renderLiveViewerHtml } from './live-ui.js';
import type { LiveHydratedState } from './types.js';

export function normalizeBoxToOrigin(
  box: BoundingBox,
  origin?: { x: number; y: number }
): BoundingBox {
  const ox = origin?.x ?? 0;
  const oy = origin?.y ?? 0;
  return {
    x: box.x - ox,
    y: box.y - oy,
    width: box.width,
    height: box.height,
  };
}

export function renderLiveReplayHtml(
  state: LiveHydratedState,
  title = 'PushMe Zero-Screenshot Replay'
): string {
  const replayState: LiveHydratedState = {
    ...state,
    mode: 'replay',
    exportedAt: state.exportedAt ?? new Date().toISOString(),
  };
  return renderLiveViewerHtml({
    mode: 'replay',
    initialState: replayState,
    title,
    enableExport: false,
  });
}

export async function writeLiveReplayHtml(
  filePath: string,
  state: LiveHydratedState,
  title?: string
): Promise<string> {
  const abs = path.resolve(filePath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const html = renderLiveReplayHtml(state, title);
  await fs.writeFile(abs, html, 'utf8');
  return abs;
}
