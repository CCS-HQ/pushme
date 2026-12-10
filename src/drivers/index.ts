import { MacosNativeDriver } from './macos-native-driver.js';
import { WindowsNativeDriver } from './windows-native-driver.js';

export * from './types.js';
export * from './native-common.js';
export * from './windows-native-driver.js';
export * from './macos-native-driver.js';
export * from './web-driver.js';

export function createPlatformNativeDriver(): WindowsNativeDriver | MacosNativeDriver {
  if (process.platform === 'win32') {
    return new WindowsNativeDriver();
  }
  if (process.platform === 'darwin') {
    return new MacosNativeDriver();
  }
  throw new Error(
    `Native desktop driver is currently supported on Windows and macOS (current platform: ${process.platform}).`
  );
}
