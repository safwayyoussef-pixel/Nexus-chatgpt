export function validateArchive(buf: Buffer, opts?: { profile?: "codex" | "chatgpt" | "auto"; requireNexusSkills?: boolean; release?: boolean }): { ok: boolean; errors: string[]; warnings: string[]; info: Record<string, unknown> };
export function validateSourceArchive(buf: Buffer): { ok: boolean; errors: string[]; warnings: string[]; info: Record<string, unknown> };
