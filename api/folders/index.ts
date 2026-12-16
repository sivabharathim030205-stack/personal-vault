import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { ApiRequest, ApiResponse } from '../../server/auth.ts';
import { handleFoldersCollection } from '../../server/handlers.ts';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  await handleFoldersCollection(req as unknown as ApiRequest, res as unknown as ApiResponse);
}
