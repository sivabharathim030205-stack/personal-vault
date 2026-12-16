import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { ApiRequest, ApiResponse } from '../../server/auth.ts';
import { handleDocumentsUpload } from '../../server/handlers.ts';

export const config = {
  api: {
    bodyParser: false,
  },
};

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  await handleDocumentsUpload(req as unknown as ApiRequest, res as unknown as ApiResponse);
}
