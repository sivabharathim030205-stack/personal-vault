import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { ApiRequest, ApiResponse } from '../../server/auth.ts';
import { handleAuthPassword } from '../../server/handlers.ts';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  await handleAuthPassword(req as unknown as ApiRequest, res as unknown as ApiResponse);
}
