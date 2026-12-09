/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/react" />

interface ImportMetaEnv {
  /** where model packs, mushaf fonts and hosted reciters' clips are (our Cloudflare R2 bucket's public URL; spec §10.5); defaults to /models, served by the dev server from MODELS_DIR */
  readonly VITE_MODEL_BASE_URL?: string;
}
