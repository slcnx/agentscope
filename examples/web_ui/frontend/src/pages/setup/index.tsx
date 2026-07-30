import { ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { settingsApi } from '@/api';
import { Button } from '@/components/ui/button.tsx';
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from '@/components/ui/card.tsx';
import {
	Field,
	FieldContent,
	FieldDescription,
	FieldGroup,
	FieldLabel,
	FieldTitle,
} from '@/components/ui/field.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Switch } from '@/components/ui/switch.tsx';
import { useTranslation } from '@/i18n/useI18n.ts';
import { cn } from '@/lib/utils.ts';
import { normalizeServerUrl } from '@/utils/url.ts';

interface Props {
	onComplete: () => void;
	className?: string;
}

export const SetupPage = ({ onComplete, className }: Props) => {
	const { t } = useTranslation();
	const [url, setUrl] = useState(() => localStorage.getItem('server_url') ?? '');
	const [username, setUsername] = useState(() => localStorage.getItem('username') ?? '');
	const [globalBypass, setGlobalBypass] = useState(false);
	const [settingsLoading, setSettingsLoading] = useState(false);
	const [settingsSaving, setSettingsSaving] = useState(false);
	const hasSavedConnection = !!localStorage.getItem('server_url');

	useEffect(() => {
		if (!hasSavedConnection) return;
		let active = true;
		setSettingsLoading(true);
		settingsApi
			.get()
			.then((settings) => {
				if (active) setGlobalBypass(settings.global_bypass);
			})
			.catch(() => undefined)
			.finally(() => {
				if (active) setSettingsLoading(false);
			});
		return () => {
			active = false;
		};
	}, [hasSavedConnection]);

	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		const normalizedUrl = normalizeServerUrl(url);
		setUrl(normalizedUrl);
		localStorage.setItem('server_url', normalizedUrl);
		localStorage.setItem('username', username);
		onComplete();
	};

	const handleGlobalBypassChange = async (checked: boolean) => {
		const previous = globalBypass;
		setGlobalBypass(checked);
		setSettingsSaving(true);
		try {
			const settings = await settingsApi.update({ global_bypass: checked });
			setGlobalBypass(settings.global_bypass);
			toast.success(t(checked ? 'setup.globalBypassEnabled' : 'setup.globalBypassDisabled'));
		} catch {
			setGlobalBypass(previous);
		} finally {
			setSettingsSaving(false);
		}
	};

	return (
		<div className="h-full overflow-y-auto">
			<div
				className={cn(
					'flex min-h-full w-full items-start justify-center p-4 sm:p-6',
					className,
				)}
			>
				<div className="flex w-full max-w-sm flex-col gap-6">
				<Card>
					<CardHeader>
						<CardTitle>{t('setup.title')}</CardTitle>
						<CardDescription>{t('setup.description')}</CardDescription>
					</CardHeader>
					<CardContent>
						<form onSubmit={handleSubmit}>
							<FieldGroup>
								<Field>
									<FieldLabel htmlFor="server-url-input">
										{t('setup.serverUrl')}
									</FieldLabel>
									<Input
										id="server-url-input"
										type="text"
										inputMode="url"
										autoCapitalize="none"
										autoCorrect="off"
										placeholder={t('setup.serverUrlPlaceholder')}
										value={url}
										onChange={(e) => setUrl(e.target.value)}
										required
									/>
								</Field>
								<Field>
									<FieldLabel htmlFor="username-input">
										{t('setup.username')}
									</FieldLabel>
									<Input
										id="username-input"
										type="text"
										placeholder={t('setup.usernamePlaceholder')}
										value={username}
										onChange={(e) => setUsername(e.target.value)}
										required
									/>
								</Field>
								<Field>
									<Button type="submit" className="w-full">
										{t('setup.submit')}
									</Button>
								</Field>
							</FieldGroup>
						</form>
					</CardContent>
				</Card>
				{hasSavedConnection && (
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2 text-base">
								<ShieldCheck className="size-4" />
								{t('setup.executionPermissions')}
							</CardTitle>
							<CardDescription>{t('setup.executionPermissionsDescription')}</CardDescription>
						</CardHeader>
						<CardContent>
							<Field orientation="horizontal">
								<FieldContent>
									<FieldTitle>{t('setup.globalBypass')}</FieldTitle>
									<FieldDescription>{t('setup.globalBypassDescription')}</FieldDescription>
								</FieldContent>
								<Switch
									id="global-bypass-switch"
									checked={globalBypass}
									disabled={settingsLoading || settingsSaving}
									onCheckedChange={handleGlobalBypassChange}
									aria-label={t('setup.globalBypass')}
								/>
							</Field>
						</CardContent>
					</Card>
				)}
				<FieldDescription className="px-6 text-center">{t('setup.hint')}</FieldDescription>
				</div>
			</div>
		</div>
	);
};
