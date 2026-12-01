import { basename } from './utils';

const extensions = {
  code: 'ts tsx js jsx mjs cjs mts cts py rb go rs java kt cs c h cpp hpp swift php lua sh bash zsh fish ps1 bat cmd',
  markup: 'html htm xml vue svelte',
  style: 'css scss sass less',
  config: 'ini cfg conf toml env properties',
  data: 'json jsonc yaml yml csv tsv sql db sqlite lock',
  document: 'md mdx rst adoc pdf doc docx odt',
  image: 'png jpg jpeg gif svg webp avif ico bmp tiff',
  audio: 'mp3 wav ogg flac aac m4a',
  video: 'mp4 webm mov avi mkv',
  archive: 'zip gz tgz tar bz2 xz 7z rar',
} as const;

type FileIconKind = keyof typeof extensions;

const byExtension = new Map<string, FileIconKind>();
for (const kind of Object.keys(extensions) as FileIconKind[]) {
  for (const extension of extensions[kind].split(' ')) byExtension.set(extension, kind);
}

export function fileIconKind(path: string): FileIconKind | 'file' {
  const name = basename(path).toLowerCase();
  if (/^(?:dockerfile|containerfile|makefile|\.env)(?:\.|$)/.test(name)) return 'config';
  if (
    /^(?:\.gitignore|\.gitattributes|\.editorconfig|\.npmrc|\.prettierrc|\.eslintrc)$/.test(name)
  ) {
    return 'config';
  }
  if (/^(?:readme|license|changelog)$/.test(name)) return 'document';

  const dot = name.lastIndexOf('.');
  return dot > 0 ? (byExtension.get(name.slice(dot + 1)) ?? 'file') : 'file';
}
