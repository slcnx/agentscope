import { client } from './client';
import type { AppSettings } from './types';

export const settingsApi = {
	get: () => client.get<AppSettings>('/settings'),
	update: (body: AppSettings) => client.patch<AppSettings>('/settings', body),
};
