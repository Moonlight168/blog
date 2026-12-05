export interface AudioInputDescriptor {
  kind: string;
  deviceId: string;
  label: string;
}

/**
 * 浏览器会标出系统默认输入设备：中文「默认 - xxx」、英文「Default - xxx」、
 * 通信设备「Communications - xxx」。用它即用户在系统里选定的那个麦克风，不猜设备类型。
 */
const SYSTEM_DEFAULT_PREFIX = /^(默认设备|默认|通信设备|通信|Default|Communications)\s*[-–—]\s*/i;

export function findSystemDefaultInput(devices: AudioInputDescriptor[]): AudioInputDescriptor | null {
  return devices.find((device) => device.kind === "audioinput" && SYSTEM_DEFAULT_PREFIX.test(device.label)) ?? null;
}

/** 去掉「默认 - 」前缀，提示里显示干净设备名 */
export function stripDefaultPrefix(label: string): string {
  return label.replace(SYSTEM_DEFAULT_PREFIX, "");
}

/** 全静音的振幅上限：低于它基本可以断定没拾到人声 */
export const SILENT_PEAK_THRESHOLD = 0.003;

/** 采样峰值振幅（0~1） */
export function peakAmplitude(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.abs(samples[i]);
    if (value > peak) peak = value;
  }
  return peak;
}
