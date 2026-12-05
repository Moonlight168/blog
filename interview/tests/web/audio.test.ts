import assert from "node:assert/strict";
import test from "node:test";
import {
  SILENT_PEAK_THRESHOLD,
  findSystemDefaultInput,
  peakAmplitude,
  stripDefaultPrefix,
  type AudioInputDescriptor,
} from "../../web/lib/audio.ts";

const input = (label: string, deviceId = label): AudioInputDescriptor => ({ kind: "audioinput", label, deviceId });

test("能认出浏览器标注的系统默认输入设备（中英文/通信设备）", () => {
  const device = input("默认 - 麦克风阵列 (适用于数字麦克风的英特尔® 智音技术)", "mic-array");
  assert.equal(findSystemDefaultInput([input("麦克风 (Steam Streaming Microphone)"), device])?.deviceId, "mic-array");
  assert.equal(findSystemDefaultInput([input("Default - Microphone (USB Audio)")])?.deviceId, "Default - Microphone (USB Audio)");
  assert.equal(findSystemDefaultInput([input("Communications - Microphone (Bluetooth)")])?.deviceId, "Communications - Microphone (Bluetooth)");
});

test("没有默认标记或只有非音频设备时返回 null，沿用浏览器默认流", () => {
  assert.equal(findSystemDefaultInput([input("麦克风阵列 (英特尔® 智音技术)")]), null);
  assert.equal(findSystemDefaultInput([{ kind: "audiooutput", label: "默认 - 扬声器", deviceId: "spk" }]), null);
  assert.equal(findSystemDefaultInput([]), null);
});

test("提示里去掉「默认 - 」前缀", () => {
  assert.equal(stripDefaultPrefix("默认 - 麦克风阵列 (英特尔® 智音技术)"), "麦克风阵列 (英特尔® 智音技术)");
  assert.equal(stripDefaultPrefix("麦克风 (USB Audio)"), "麦克风 (USB Audio)");
});

test("峰值振幅：全静音为 0，正常说话音量高于静音阈值", () => {
  assert.equal(peakAmplitude(new Float32Array(16000)), 0);
  assert.ok(SILENT_PEAK_THRESHOLD > 0);
  assert.ok(peakAmplitude(Float32Array.from([0, 0.02, -0.03, 0])) > SILENT_PEAK_THRESHOLD);
});
