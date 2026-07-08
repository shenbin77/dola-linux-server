/**
 * DOLA Browser Provider for Toonflow.
 * ??? DOLA CDP API Server ?????????????????DOLA ?????????????????
 * @version 1.0
 */

// ============================================================
// ??????
// ============================================================

type VideoMode =
  | "singleImage"
  | "startEndRequired"
  | "endFrameOptional"
  | "startFrameOptional"
  | "text"
  | (`videoReference:${number}` | `imageReference:${number}` | `audioReference:${number}`)[];

interface TextModel { name: string; modelName: string; type: "text"; think: boolean; }
interface ImageModel { name: string; modelName: string; type: "image"; mode: ("text" | "singleImage" | "multiReference")[]; associationSkills?: string; }
interface VideoModel { name: string; modelName: string; type: "video"; mode: VideoMode[]; associationSkills?: string; audio: "optional" | false | true; durationResolutionMap: { duration: number[]; resolution: string[] }[]; }
interface TTSModel { name: string; modelName: string; type: "tts"; voices: { title: string; voice: string }[]; }

interface VendorConfig {
  id: string; version: string; name: string; author: string;
  description?: string; icon?: string;
  inputs: { key: string; label: string; type: "text" | "password" | "url"; required: boolean; placeholder?: string }[];
  inputValues: Record<string, string>;
  models: (TextModel | ImageModel | VideoModel | TTSModel)[];
}

type ReferenceList =
  | { type: "image"; sourceType: "base64"; base64: string }
  | { type: "audio"; sourceType: "base64"; base64: string }
  | { type: "video"; sourceType: "base64"; base64: string };

interface ImageConfig { prompt: string; referenceList?: Extract<ReferenceList, { type: "image" }>[]; size: "1K" | "2K" | "4K"; aspectRatio: `${number}:${number}`; }
interface VideoConfig { duration: number; resolution: string; aspectRatio: "16:9" | "9:16"; prompt: string; referenceList?: ReferenceList[]; audio?: boolean; mode: VideoMode[]; }
interface TTSConfig { text: string; voice: string; speechRate: number; pitchRate: number; volume: number; referenceList?: Extract<ReferenceList, { type: "audio" }>[]; }

interface PollResult { completed: boolean; data?: string; error?: string; }

// ============================================================
// ??????
// ============================================================

declare const axios: any;
declare const logger: (msg: string) => void;
declare const urlToBase64: (url: string) => Promise<string>;
declare const pollTask: (fn: () => Promise<PollResult>, interval?: number, timeout?: number) => Promise<PollResult>;

declare const exports: {
  vendor: VendorConfig;
  textRequest: (m: TextModel, t: boolean, tl: 0 | 1 | 2 | 3) => any;
  imageRequest: (c: ImageConfig, m: ImageModel) => Promise<string>;
  videoRequest: (c: VideoConfig, m: VideoModel) => Promise<string>;
  ttsRequest: (c: TTSConfig, m: TTSModel) => Promise<string>;
};

// ============================================================
// ????????
// ============================================================

const vendor: VendorConfig = {
  id: "dola",
  version: "1.0",
  author: "Codex",
  name: "DOLA Browser (Free)",
  description: "??????????????? DOLA ??????????????????????? API?????Chrome CDP ??? dola.com??,
  icon: "",
  inputs: [
    { key: "apiBaseUrl", label: "DOLA CDP API Server URL", type: "url", required: true, placeholder: "http://127.0.0.1:18762" },
  ],
  inputValues: {
    apiBaseUrl: "http://127.0.0.1:18762",
  },
  models: [
    {
      name: "DOLA Browser Video",
      modelName: "dola-browser-video",
      type: "video",
      mode: ["text", "singleImage", "startEndRequired"],
      audio: false,
      associationSkills: "Free video generation through DOLA browser automation. Supports text-to-video and image-to-video.",
      durationResolutionMap: [
        { duration: [5, 10], resolution: ["720p"] },
      ],
    },
  ],
};

// ============================================================
// ??????
// ============================================================

const getApiBaseUrl = (): string => {
  return (vendor.inputValues.apiBaseUrl || "http://127.0.0.1:18762").replace(/\/+$/, "");
};

const normalizeImageForVideo = (value: string): string => {
  const raw = String(value || "").trim();
  if (!raw) return raw;
  return raw.replace(/^data:image\/[^;]+;base64,/i, "");
};

// ============================================================
// ????????
// ============================================================

const textRequest = (model: TextModel, think: boolean, thinkLevel: 0 | 1 | 2 | 3) => {
  throw new Error("DOLA Browser provider does not support text generation");
};

const imageRequest = async (config: ImageConfig, model: ImageModel): Promise<string> => {
  throw new Error("DOLA Browser provider does not support image generation");
};

const videoRequest = async (config: VideoConfig, model: VideoModel): Promise<string> => {
  const baseUrl = getApiBaseUrl();
  logger("DOLA Browser: submitting video generation task");

  // ????????
  const imageBase64List = (config.referenceList || [])
    .filter((item) => item.type === "image")
    .slice(0, 2)
    .map((item) => item.base64);

  // ????????(DOLA ??? 5s ??10s)
  const duration = Number(config.duration || 10);
  const safeDuration = (duration <= 5) ? 5 : 10;

  // ?????????
  const submitResp = await axios.post(`${baseUrl}/video/generate`, {
    prompt: config.prompt,
    imageBase64List,
    duration: safeDuration,
  });

  const taskId = submitResp.data?.taskId;
  if (!taskId) throw new Error(`DOLA API did not return taskId: ${JSON.stringify(submitResp.data).slice(0, 500)}`);

  logger(`DOLA Browser: task ${taskId} submitted, polling for result...`);

  // ??????????????20 ?????
  const pollResult = await pollTask(async () => {
    const statusResp = await axios.get(`${baseUrl}/video/status/${taskId}`);
    const status = statusResp.data?.status;
    const error = statusResp.data?.error;

    if (status === "failed") {
      return { completed: true, error: error || "DOLA generation failed" };
    }
    if (status === "completed") {
      return { completed: true, data: "completed" };
    }
    return { completed: false };
  }, 10000, 1200000); // ??10 ??????????20 ???

  if (pollResult.error) throw new Error(pollResult.error);

  // ?????????
  const resultResp = await axios.get(`${baseUrl}/video/result/${taskId}`);
  const videoBase64 = resultResp.data?.videoBase64;
  if (!videoBase64) throw new Error(`DOLA API did not return video base64: ${JSON.stringify(resultResp.data).slice(0, 500)}`);

  logger(`DOLA Browser: video received, size=${videoBase64.length} chars base64`);
  return videoBase64;
};

const ttsRequest = async (config: TTSConfig, model: TTSModel): Promise<string> => {
  throw new Error("DOLA Browser provider does not support TTS");
};

// ============================================================
// ???
// ============================================================

exports.vendor = vendor;
exports.textRequest = textRequest;
exports.imageRequest = imageRequest;
exports.videoRequest = videoRequest;
exports.ttsRequest = ttsRequest;
export {};
