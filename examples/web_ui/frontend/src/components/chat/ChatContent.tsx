import {
	type ContentBlock,
	getContentBlocks,
	type Msg,
	type ToolCallBlock,
} from '@agentscope-ai/agentscope/message';
import React, { useCallback, useLayoutEffect, useMemo, useRef } from 'react';

import { ASMessageBubble } from '@/components/chat/ASMessageBubble.tsx';
import { ConfirmCard } from '@/components/chat/ConfirmCard.tsx';
import { FlipCard } from '@/components/chat/FlipCard.tsx';
import { TextInput } from '@/components/chat/TextInput.tsx';
import {
	MessageScroller,
	MessageScrollerButton,
	MessageScrollerContent,
	MessageScrollerItem,
	MessageScrollerProvider,
	MessageScrollerViewport,
} from '@/components/ui/message-scroller.tsx';
import { Spinner } from '@/components/ui/spinner';
import type { ReplyPhase } from '@/hooks/useMessages';
import { useTranslation } from '@/i18n/useI18n';
import { cn } from '@/lib/utils';

const LOAD_MORE_THRESHOLD_PX = 100;

interface ChatContentProps {
	msgs: Msg[];
	/**
	 * Reply lifecycle phase from ``useMessages`` — forwarded to
	 * ``TextInput`` so the single send / stop button can pick its
	 * icon, tooltip, disabled state and click handler from one source.
	 */
	phase: ReplyPhase;
	disabled: boolean;
	hasMore: boolean;
	loadingMore: boolean;
	onLoadMore: () => Promise<boolean>;
	onSend: (content: ContentBlock[]) => void;
	onUserConfirm: (
		toolCall: ToolCallBlock,
		confirm: boolean,
		replyId: string,
		rules?: ToolCallBlock['suggested_rules'],
	) => void;
	autoComplete?: (input: string) => string | null;
	className?: string;
	/** Called when the user clicks the stop button. */
	onInterrupt?: () => void;
	/**
	 * Optional content pinned at the bottom of the chat — between the
	 * message scroll area and the text input (e.g. pending subagent HITL
	 * cards on a team leader's view). Rendered below the conversation so
	 * a pending confirmation sits next to the input, where the user is
	 * looking, rather than scrolled off the top.
	 */
	footerSlot?: React.ReactNode;
	/** @see TextInputProps.allowedInputTypes */
	allowedInputTypes: string[];
	/** @see TextInputProps.fileProcessor */
	fileProcessor: (file: File) => Promise<ContentBlock | null>;
	/** @see TextInputProps.deferredInput */
	deferredInput?: ContentBlock[] | null;
	/** @see TextInputProps.onCancelDefer */
	onCancelDefer?: () => void;
}

const ChatContentComponent: React.FC<ChatContentProps> = ({
	msgs,
	phase,
	disabled,
	hasMore,
	loadingMore,
	onLoadMore,
	onSend,
	onUserConfirm,
	autoComplete,
	className,
	onInterrupt,
	footerSlot,
	allowedInputTypes,
	fileProcessor,
	deferredInput,
	onCancelDefer,
}) => {
	const { t } = useTranslation();
	const isEmpty = msgs.length === 0;
	const scrollAreaRef = useRef<HTMLDivElement>(null);
	const lastScrollTopRef = useRef<number>(0);
	const pendingPrependRef = useRef<{
		firstMessageId: string;
		scrollHeight: number;
		scrollTop: number;
	} | null>(null);

	const toConfirmedToolCalls = useMemo(() => {
		if (msgs.length === 0) return [];

		const lastMsg = msgs[msgs.length - 1];
		return getContentBlocks(lastMsg, 'tool_call')
			.filter((tc) => tc.state === 'asking')
			.map((tc) => ({ replyId: lastMsg.id, toolCall: tc }));
	}, [msgs]);

	// Restore the viewport after older messages are prepended.
	useLayoutEffect(() => {
		if (msgs.length === 0) {
			pendingPrependRef.current = null;
			lastScrollTopRef.current = 0;
			return;
		}

		const pending = pendingPrependRef.current;
		const scrollArea = scrollAreaRef.current;
		if (!pending || !scrollArea || msgs[0]?.id === pending.firstMessageId) return;

		const heightDelta = scrollArea.scrollHeight - pending.scrollHeight;
		const nextScrollTop = pending.scrollTop + heightDelta;
		lastScrollTopRef.current = nextScrollTop;
		scrollArea.scrollTop = nextScrollTop;
		pendingPrependRef.current = null;
	}, [msgs]);

	const handleScroll = useCallback(
		(event: React.UIEvent<HTMLDivElement>) => {
			const scrollArea = event.currentTarget;
			const { scrollTop, scrollHeight } = scrollArea;
			const wasScrollingUp = scrollTop < lastScrollTopRef.current;
			lastScrollTopRef.current = scrollTop;
			const firstMessageId = msgs[0]?.id;

			if (
				!wasScrollingUp ||
				scrollTop >= LOAD_MORE_THRESHOLD_PX ||
				!firstMessageId ||
				!hasMore ||
				loadingMore ||
				pendingPrependRef.current
			) {
				return;
			}

			pendingPrependRef.current = {
				firstMessageId,
				scrollHeight,
				scrollTop,
			};
			void onLoadMore().then((loaded) => {
				if (!loaded) pendingPrependRef.current = null;
			});
		},
		[hasMore, loadingMore, msgs, onLoadMore],
	);

	// On an empty session the prompt and the input centre together, so every box
	// down to the message list shrinks to its content instead of filling.
	return (
		<div
			className={cn(
				'flex flex-col h-full w-full items-center gap-4',
				isEmpty && 'justify-center',
				className,
			)}
		>
			{isEmpty ? (
				<p className="text-center text-lg mb-2">{t('chat.greeting')}</p>
			) : (
				<MessageScrollerProvider autoScroll={true} defaultScrollPosition={'end'}>
					<MessageScroller>
						{loadingMore ? (
							<div
								role="status"
								aria-label="Loading older messages"
								className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-8 items-center justify-center"
							>
								<Spinner className="text-muted-foreground" />
							</div>
						) : null}
						<MessageScrollerViewport ref={scrollAreaRef} onScroll={handleScroll}>
							<MessageScrollerContent>
								{msgs.map((message) => (
									<MessageScrollerItem key={message.id} messageId={message.id}>
										<ASMessageBubble
											key={message.id}
											message={message}
											onUserConfirm={onUserConfirm}
										/>
									</MessageScrollerItem>
								))}
							</MessageScrollerContent>
						</MessageScrollerViewport>
						<MessageScrollerButton className="rounded-full" />
					</MessageScroller>
				</MessageScrollerProvider>
			)}

			<div className="relative min-w-full max-w-full w-full">
				<FlipCard
					visible={toConfirmedToolCalls.length > 0 || footerSlot !== null}
					className="absolute bottom-full left-0 right-0 mb-2 z-50"
				>
					{toConfirmedToolCalls.length > 0 ? (
						<ConfirmCard
							toolCall={toConfirmedToolCalls[0].toolCall}
							onUserConfirm={async (confirm, rules) => {
								onUserConfirm(
									toConfirmedToolCalls[0].toolCall,
									confirm,
									toConfirmedToolCalls[0].replyId,
									rules,
								);
							}}
						/>
					) : (
						footerSlot
					)}
				</FlipCard>
				<TextInput
					className="min-w-full max-w-full w-full"
					onSend={onSend}
					disabled={disabled}
					autoComplete={autoComplete}
					allowedInputTypes={allowedInputTypes}
					fileProcessor={fileProcessor}
					phase={phase}
					onInterrupt={onInterrupt}
					deferredInput={deferredInput}
					onCancelDefer={onCancelDefer}
				/>{' '}
			</div>
		</div>
	);
};

export const ChatContent = React.memo(ChatContentComponent);
