export interface ZipEntry { name: string; flags: number; method: number; crc: number; compressedSize: number; size: number; localOffset: number; externalAttrs: number; isDirectory: boolean }
export function readZip(buf: Buffer | Uint8Array): { entries: ZipEntry[]; read(entry: string | ZipEntry): Buffer };
export function writeZip(entries: Array<{ name: string; data: Buffer | string; mode?: number }>, opts?: { date?: Date }): Buffer;
