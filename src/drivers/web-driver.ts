import type { PageTransport } from '../cdp/transport.js';
import type { CdpTarget, SurfaceCapabilities, SurfaceInfo } from '../types.js';

export const WEB_SURFACE_CAPABILITIES: SurfaceCapabilities = {
  cssInspect: true,
  wcagContrast: true,
  networkMock: true,
  viewportEmulation: true,
  screenshot: true,
  focusFreeActions: true,
};

export class WebSurfaceDriver {
  readonly driverKind = 'web' as const;
  readonly capabilities = WEB_SURFACE_CAPABILITIES;

  constructor(
    public readonly transport: PageTransport,
    public readonly target: CdpTarget | null
  ) {}

  get connected(): boolean {
    return this.transport.connected;
  }

  get activeSurface(): SurfaceInfo | null {
    if (!this.target) return null;
    return {
      id: this.target.id,
      kind: 'web',
      title: this.target.title,
      url: this.target.url,
    };
  }
}
