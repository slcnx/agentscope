import { EventType, ReplyFinishedReason } from '@agentscope-ai/agentscope/event';
import type {
	AgentEvent,
	CustomEvent,
	DataBlockStartEvent,
	DataBlockDeltaEvent,
	DataBlockEndEvent,
	ExceedMaxItersEvent,
	ModelCallEndEvent,
	ReplyStartEvent,
	UserConfirmResultEvent,
} from '@agentscope-ai/agentscope/event';
import { appendEvent, AssistantMsg, UserMsg } from '@agentscope-ai/agentscope/message';
import type { Msg, ContentBlock } from '@agentscope-ai/agentscope/message';
import type { ToolCallBlock } from '@agentscope-ai/agentscope/message';
import { useState, useCallback, useRef, useEffect } from 'react';
import { toast } from 'sonner';

import { sessionApi } from '@/api';
import { chatApi } from '@/api';
import type { ContextUsage } from '@/api/types';
import { useAudioManager } from '@/context/AudioContext';
import { useTranslation } from '@/i18n/useI18n';

/**
 * One pending subagent HITL request, projected from a team *member*
 * session onto its *leader* session so the leader UI can render and
 * resolve it. Mirrors the Python payload written by
 * ``SubagentHitlProjector`` and pushed/replayed as a ``CustomEvent``
 * (``name="subagent_require_user_confirm"``).
 */
export type SubagentHitlEntry = {
	worker_session_id: string;
	worker_agent_id: string;
	worker_agent_name: string;
	reply_id: string;
	event_type: 'require_user_confirm' | 'require_external_execution';
	/** The original ``RequireUserConfirmEvent`` payload (serialized). */
	event: { tool_calls?: ToolCallBlock[] } & Record<string, unknown>;
	created_at: string;
};

/**
 * Return true if ``msg`` is an assistant reply currently parked on a
 * pending tool_call (awaiting user confirmation or an external
 * execution result). Used both to detect the "in-flight reply on page
 * load" case and as the SDK-gap workaround that hides the confirm
 * card once the paired tool_result lands.
 */
const hasPendingToolCall = (msg: Msg | undefined): boolean => {
	if (!msg || msg.role !== 'assistant') return false;
	for (const block of msg.content) {
		if (block.type !== 'tool_call') continue;
		const state = (block as ToolCallBlock).state;
		if (state === 'asking' || state === 'submitted') return true;
	}
	return false;
};

const hitlKey = (e: { worker_session_id: string; reply_id: string }) =>
	`${e.worker_session_id}:${e.reply_id}`;

/**
 * Finalize an in-memory reply when the server cannot emit REPLY_END.
 * This client-local stamp is not persisted and will not survive a refresh.
 */
const finishMessage = (msg: Msg, reason: ReplyFinishedReason, finishedAt: string) => {
	if (!msg.finished_at) msg.finished_at = finishedAt;
	msg.finished_reason = reason;
};

/**
 * Lifecycle phase of the reply currently owned by this session.
 *
 * - ``idle`` — no in-flight reply; the send button is enabled.
 * - ``streaming`` — a reply is in progress (either actively producing
 *   events or parked awaiting HITL). The send button is replaced by a
 *   Stop button. The parked-vs-generating distinction is not tracked
 *   here; HITL cards render themselves from message content when a
 *   ``RequireUserConfirmEvent`` block is present.
 * - ``interrupting`` — the user has requested a stop and we are
 *   waiting for the backend's terminating ``ReplyEndEvent``. Stop
 *   button is shown but disabled so users cannot spam it. Falls back
 *   to ``idle`` after a 10s safety timeout in case the terminating
 *   event never arrives (dropped SSE frame, backend bug, etc.).
 */
export type ReplyPhase = 'idle' | 'streaming' | 'interrupting';

/** Safety fallback: terminate locally if REPLY_END is not seen. */
const INTERRUPT_TIMEOUT_MS = 10_000;

/**
 * Maximum silence window during an in-flight ``streaming`` reply. When the
 * backend produces no ``AgentEvent`` for this many milliseconds while a reply
 * is still open (unhandled LLM exception, crashed worker process, dropped
 * network packet on the SSE connection), the frontend falls back to ``idle``
 * and surfaces a descriptive error so the spinner / Stop button do not stick
 * indefinitely (issue #2110).
 *
 * The value is intentionally generous at 45 s because long tool calls (e.g.
 * web search, code sandbox, or a slow LLM ``n`` parameter run) are legitimately
 * silent for 10 s – 30 s. Short values would false-positive stall-detect
 * running requests.
 */
const STALL_TIMEOUT_MS = 45_000;

/**
 * Manages messages for a single ``(agentId, sessionId)`` pair.
 *
 * Event delivery has two independent channels:
 *
 * - **History** — ``GET /sessions/{sid}/messages`` fetches persisted
 *   ``Msg`` objects (each a complete reply).
 * - **Live stream** — ``GET /sessions/{sid}/stream`` is a long-lived
 *   SSE connection that pushes ``AgentEvent`` deltas as they are
 *   produced by any chat run on this session (user-triggered,
 *   background retrigger, team member message, …).
 *
 * The hook opens the SSE connection immediately after fetching
 * history. User input and human-in-the-loop confirmations are sent
 * via ``POST /chat/`` (fire-and-forget); the resulting events arrive
 * through the already-open SSE connection.
 *
 * ``phase`` is driven by event content, not HTTP lifecycle: it moves
 * to ``streaming`` on ``ReplyStartEvent`` and back to ``idle`` on
 * ``ReplyEndEvent`` or a service-level ``chat_run_error``. Calling
 * ``interrupt()`` moves it to
 * ``interrupting`` until the terminating ``ReplyEndEvent`` arrives (or
 * a 10s safety timeout fires).
 *
 * @param agentId - The agent whose session to subscribe. ``null`` to
 *   skip.
 * @param sessionId - The session to subscribe. ``null`` to skip.
 * @returns Object with message state, pagination controls, reply
 *   lifecycle state, and chat actions.
 */
export function useMessages(
	agentId: string | null,
	sessionId: string | null,
	options?: {
		/**
		 * Called when a ``CUSTOM`` event with ``name="team_updated"``
		 * arrives — the team membership has changed (TeamCreate /
		 * AgentCreate / TeamDelete ran). The typical response is to
		 * refetch the session list so the team sidebar updates.
		 */
		onTeamUpdated?: () => void;
		/**
		 * Called when a ``CUSTOM`` event with ``name="state_updated"``
		 * arrives — agent state (tasks / permission) changed during a
		 * tool call. The ``value`` payload contains the latest
		 * ``tasks_context`` and ``permission_context``.
		 */
		onStateUpdated?: (value: Record<string, unknown>) => void;
		/**
		 * Called as soon as a model call reports usage. The final
		 * persisted context usage arrives later through ``state_updated``.
		 */
		onContextUsageUpdated?: (usage: Partial<ContextUsage>) => void;
	},
) {
	const { t } = useTranslation();
	const [msgs, setMsgs] = useState<Msg[]>([]);
	const [loading, setLoading] = useState(false);
	const [hasMore, setHasMore] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [phase, setPhase] = useState<ReplyPhase>('idle');
	const [error, setError] = useState<Error | null>(null);
	// Pending subagent HITL cards projected onto this (leader) session.
	const [subagentHitl, setSubagentHitl] = useState<SubagentHitlEntry[]>([]);
	// Deferred input: user typed while agent is replying, queued for
	// auto-send once the current reply ends (ReplyEndEvent).
	const [deferredInput, setDeferredInput] = useState<ContentBlock[] | null>(
		null,
	);

	const msgsRef = useRef<Msg[]>([]);
	const currentReplyRef = useRef<Msg | null>(null);
	const abortRef = useRef<AbortController | null>(null);
	const rafRef = useRef<number | null>(null);
	const hasMoreRef = useRef(false);
	const loadingMoreRef = useRef(false);
	const paginationGenerationRef = useRef(0);
	// Timer that reverts ``interrupting`` back to ``idle`` if the
	// terminating REPLY_END never arrives (dropped SSE frame, etc.).
	const interruptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Timer that recovers an in-flight reply when the event stream goes silent.
	const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Stable reference to the ``send`` callback so that ``processEvent``
	// can access it without a stale closure when auto-flushing deferred
	// input on REPLY_END.
	const sendRef = useRef<(content: ContentBlock[]) => Promise<void>>(
		async () => {},
	);
	// Hold the deferred input in a ref so the REPLY_END handler can
	// atomically read-and-clear it, preventing double-flush under
	// React StrictMode which double-invokes state updater functions
	// in development.
	const deferredRef = useRef<ContentBlock[] | null>(null);

	const clearInterruptTimer = useCallback(() => {
		if (interruptTimerRef.current !== null) {
			clearTimeout(interruptTimerRef.current);
			interruptTimerRef.current = null;
		}
	}, []);

	const clearStallTimer = useCallback(() => {
		if (stallTimerRef.current !== null) {
			clearTimeout(stallTimerRef.current);
			stallTimerRef.current = null;
		}
	}, []);

	const audioManager = useAudioManager();
	const { t } = useTranslation();

	const optionsRef = useRef(options);
	useEffect(() => {
		optionsRef.current = options;
	}, [options]);
	const scheduleUpdate = useCallback(() => {
		if (rafRef.current !== null) return;
		rafRef.current = requestAnimationFrame(() => {
			rafRef.current = null;
			setMsgs([...msgsRef.current]);
		});
	}, []);

	const finalizeCurrentReply = useCallback(
		(reason: ReplyFinishedReason) => {
			if (currentReplyRef.current) {
				finishMessage(currentReplyRef.current, reason, new Date().toISOString());
			}
			currentReplyRef.current = null;
			clearInterruptTimer();
			setPhase('idle');
			scheduleUpdate();
		},
		[clearInterruptTimer, scheduleUpdate],
	);

	const reportReplyFailure = useCallback(
		(message: string, offerRefresh = false) => {
			clearStallTimer();
			finalizeCurrentReply(ReplyFinishedReason.ERROR);
			audioManager?.stopLivePlayback();
			setError(new Error(message));
			if (offerRefresh) {
				toast.error(message, {
					action: {
						label: t('chat.refresh'),
						onClick: () => window.location.reload(),
					},
				});
			} else {
				toast.error(message);
			}
		},
		[audioManager, clearStallTimer, finalizeCurrentReply, t],
	);

	/** Restart the recovery timer whenever an in-flight reply makes progress. */
	const restartStallTimer = useCallback(() => {
		clearStallTimer();
		stallTimerRef.current = setTimeout(() => {
			stallTimerRef.current = null;
			reportReplyFailure(
				`The backend stopped producing events for ${STALL_TIMEOUT_MS / 1000}s` +
					' during this chat run. Please retry your message.',
			);
		}, STALL_TIMEOUT_MS);
	}, [clearStallTimer, reportReplyFailure]);

	/** Apply a single AgentEvent to the in-progress reply. */
	const processEvent = useCallback(
		(event: AgentEvent) => {
			// Custom events are service-layer notifications, not agent
			// reply content — route them to callbacks and skip appendEvent.
			if (event.type === EventType.CUSTOM) {
				const custom = event as CustomEvent;
				if (custom.name === 'chat_run_error') {
					reportReplyFailure(t('chat.runFailed'));
				} else if (custom.name === 'team_updated') {
					optionsRef.current?.onTeamUpdated?.();
				} else if (custom.name === 'state_updated' && custom.value) {
					optionsRef.current?.onStateUpdated?.(custom.value as Record<string, unknown>);
				} else if (custom.name === 'subagent_require_user_confirm') {
					// A team member is asking for confirmation; show (or
					// refresh) its card on this leader view. Dedup by
					// (worker_session_id, reply_id).
					const e = custom.value as unknown as SubagentHitlEntry;
					setSubagentHitl((prev) => [
						...prev.filter((x) => hitlKey(x) !== hitlKey(e)),
						e,
					]);
				} else if (custom.name === 'subagent_user_confirm_result') {
					// The member resolved (or its run ended); clear the card.
					const v = custom.value as { worker_session_id: string; reply_id: string };
					setSubagentHitl((prev) => prev.filter((x) => hitlKey(x) !== hitlKey(v)));
				}
				return;
			}
			if (event.type === EventType.REPLY_START) {
				audioManager?.stopAllPlayback();
				const e = event as ReplyStartEvent;
				const msg = AssistantMsg({ id: e.reply_id, name: e.name, content: [] });
				msgsRef.current = [...msgsRef.current, msg];
				currentReplyRef.current = msg;
				clearInterruptTimer();
				setError(null);
				setPhase('streaming');
				restartStallTimer();
			} else if (event.type === EventType.MODEL_CALL_END) {
				const e = event as ModelCallEndEvent;
				optionsRef.current?.onContextUsageUpdated?.({
					current_tokens: (e.input_tokens ?? 0) + (e.output_tokens ?? 0),
				});
				if (currentReplyRef.current) {
					appendEvent(currentReplyRef.current, event);
				}
				restartStallTimer();
			} else if (event.type === EventType.EXCEED_MAX_ITERS) {
				const e = event as ExceedMaxItersEvent;
				setError(new Error(t('chat.error.exceedMaxIters', { name: e.name })));
				restartStallTimer();
			} else if (event.type === EventType.REPLY_END) {
				if (currentReplyRef.current) {
					appendEvent(currentReplyRef.current, event);
				}
				currentReplyRef.current = null;
				clearInterruptTimer();
				clearStallTimer();
				setPhase('idle');
				// Flush any deferred user input that was queued during
				// the just-completed reply.  Read-and-clear via a ref
				// so React StrictMode (which double-invokes state
				// updaters) cannot schedule the send twice.
				if (deferredRef.current) {
					const toSend = deferredRef.current;
					deferredRef.current = null;
					setDeferredInput(null);
					setTimeout(() => {
						sendRef.current(toSend);
					}, 0);
				}
			} else if (currentReplyRef.current) {
				appendEvent(currentReplyRef.current, event);
				restartStallTimer();
			}

			// Route streaming audio DataBlocks to the audio manager. They still
			// flow through `appendEvent` above (which builds up `source.data`
			// in the Msg), but MessageBubble reads playback state from the
			// manager so it can show progress and autoplay on completion.
			if (audioManager) {
				if (event.type === EventType.DATA_BLOCK_START) {
					const e = event as DataBlockStartEvent;
					if (e.media_type.startsWith('audio/')) {
						audioManager.start(e.block_id, e.media_type);
					}
				} else if (event.type === EventType.DATA_BLOCK_DELTA) {
					const e = event as DataBlockDeltaEvent;
					if (e.media_type.startsWith('audio/')) {
						audioManager.append(e.block_id, e.data);
					}
				} else if (event.type === EventType.DATA_BLOCK_END) {
					const e = event as DataBlockEndEvent;
					// `end` is a no-op when the block isn't being tracked, so
					// we can call it unconditionally.
					audioManager.end(e.block_id);
				}
			}

			scheduleUpdate();
		},
		[
			scheduleUpdate,
			audioManager,
			clearInterruptTimer,
			clearStallTimer,
			reportReplyFailure,
			restartStallTimer,
			t,
		],
	);

	// ── Lifecycle: fetch history + open SSE stream ──────────────────
	useEffect(() => {
		paginationGenerationRef.current += 1;
		msgsRef.current = [];
		currentReplyRef.current = null;
		hasMoreRef.current = false;
		loadingMoreRef.current = false;
		setMsgs([]);
		setHasMore(false);
		setLoadingMore(false);
		setError(null);
		clearInterruptTimer();
		clearStallTimer();
		setPhase('idle');
		setSubagentHitl([]);
		audioManager?.disposeAll();

		if (!agentId || !sessionId) return;

		const controller = new AbortController();
		abortRef.current = controller;
		let cancelled = false;

		(async () => {
			// 1. Fetch persisted history
			setLoading(true);
			try {
				const { messages, is_running, has_more } = await sessionApi.messages(
					sessionId,
					agentId,
				);
				if (cancelled) return;
				msgsRef.current = messages;
				hasMoreRef.current = has_more;
				setHasMore(has_more);
				// If a reply is in flight (running on a worker) OR the
				// tail msg is parked on a pending tool_call (awaiting
				// user confirmation / external execution), initialise the
				// phase to ``streaming`` so the interrupt button is
				// available immediately — otherwise a fresh page load
				// while parked leaves the UI stuck on ``idle`` with no
				// way to abort.
				const tail = messages[messages.length - 1];
				if (is_running || hasPendingToolCall(tail)) {
					setPhase('streaming');
					if (tail?.role === 'assistant' && !tail.finished_at) {
						// Prime the ref so continuation events (which
						// arrive without a fresh REPLY_START) apply to
						// the right msg.
						currentReplyRef.current = tail ?? null;
					}
					if (is_running && !hasPendingToolCall(tail)) {
						restartStallTimer();
					}
				} else if (tail?.role === 'assistant' && !tail.finished_at) {
					// The server is idle, so an unfinished non-HITL tail can only
					// be left by a worker/process failure that could not emit its
					// terminal event.
					finishMessage(tail, ReplyFinishedReason.ERROR, new Date().toISOString());
				}
				scheduleUpdate();
			} catch (e) {
				if (!cancelled) setError(e as Error);
				return;
			} finally {
				if (!cancelled) setLoading(false);
			}

			// 2. Open SSE long connection for live events
			try {
				for await (const event of sessionApi.streamEvents(
					sessionId,
					agentId,
					controller.signal,
				)) {
					if (cancelled) break;
					processEvent(event);
				}
				if (!cancelled) {
					reportReplyFailure(t('chat.connectionLost'), true);
				}
			} catch (e) {
				if ((e as Error).name !== 'AbortError' && !cancelled) {
					reportReplyFailure(t('chat.connectionLost'), true);
				}
			}
		})();

		return () => {
			cancelled = true;
			paginationGenerationRef.current += 1;
			controller.abort();
			abortRef.current = null;
			deferredRef.current = null;
			clearInterruptTimer();
			clearStallTimer();
		};
	}, [
		agentId,
		sessionId,
		scheduleUpdate,
		processEvent,
		audioManager,
		clearInterruptTimer,
		clearStallTimer,
		reportReplyFailure,
		restartStallTimer,
		t,
	]);

	/** Fetch and prepend the next page of messages before the oldest one. */
	const loadMore = useCallback(async (): Promise<boolean> => {
		if (!agentId || !sessionId || !hasMoreRef.current || loadingMoreRef.current) {
			return false;
		}

		const oldestMsgId = msgsRef.current[0]?.id;
		if (!oldestMsgId) {
			hasMoreRef.current = false;
			setHasMore(false);
			return false;
		}

		loadingMoreRef.current = true;
		setLoadingMore(true);
		const generation = paginationGenerationRef.current;

		try {
			const { messages, has_more } = await sessionApi.messages(sessionId, agentId, {
				before: oldestMsgId,
			});

			if (generation !== paginationGenerationRef.current) {
				return false;
			}

			const existingIds = new Set(msgsRef.current.map((msg) => msg.id));
			const olderMessages = messages.filter((msg) => !existingIds.has(msg.id));
			hasMoreRef.current = has_more;
			setHasMore(has_more);

			if (olderMessages.length === 0) return false;

			msgsRef.current = [...olderMessages, ...msgsRef.current];
			setMsgs([...msgsRef.current]);
			return true;
		} catch (e) {
			if (generation === paginationGenerationRef.current) {
				setError(e as Error);
			}
			return false;
		} finally {
			if (generation === paginationGenerationRef.current) {
				loadingMoreRef.current = false;
				setLoadingMore(false);
			}
		}
	}, [agentId, sessionId]);

	/**
	 * Send a user message. Appends the message to the local list
	 * optimistically, then fires a ``POST /chat/`` trigger. Events
	 * arrive via the already-open SSE connection.
	 *
	 * @param content - The message content blocks.
	 */
	const send = useCallback(
		async (content: ContentBlock[]) => {
			if (!agentId || !sessionId) return;

			const userMsg = UserMsg({ name: 'user', content });
			msgsRef.current = [...msgsRef.current, userMsg];
			scheduleUpdate();

			try {
				await chatApi.trigger({
					agent_id: agentId,
					session_id: sessionId,
					input: userMsg,
				});
			} catch (e) {
				setError(e as Error);
			}
		},
		[agentId, sessionId, scheduleUpdate],
	);
	// Keep the send ref in sync so processEvent can auto-flush.
	useEffect(() => {
		sendRef.current = send;
	}, [send]);

	/**
	 * Confirm or deny a tool call (human-in-the-loop). Fires a
	 * ``POST /chat/`` with a ``UserConfirmResultEvent``; events
	 * arrive via SSE.
	 *
	 * @param toolCall - The tool call block to confirm/deny.
	 * @param confirm - Whether the user confirmed.
	 * @param replyId - The reply id the tool call belongs to.
	 * @param rules - Optional permission rules to attach.
	 */
	const onUserConfirm = useCallback(
		async (
			toolCall: ToolCallBlock,
			confirm: boolean,
			replyId: string,
			rules?: ToolCallBlock['suggested_rules'],
		) => {
			if (!agentId || !sessionId) return;

			// Restore the ref so continuation events (no REPLY_START)
			// have a target.
			currentReplyRef.current = msgsRef.current.find((m) => m.id === replyId) ?? null;

			const event: UserConfirmResultEvent = {
				type: EventType.USER_CONFIRM_RESULT,
				id: crypto.randomUUID(),
				created_at: new Date().toISOString(),
				reply_id: replyId,
				confirm_results: [
					{ confirmed: confirm, tool_call: toolCall, rules: rules ?? null },
				],
			};

			try {
				await chatApi.trigger({
					agent_id: agentId,
					session_id: sessionId,
					input: event,
				});
			} catch (e) {
				setError(e as Error);
			}
		},
		[agentId, sessionId],
	);

	/** Abort the current SSE connection. */
	const abort = useCallback(() => {
		abortRef.current?.abort();
	}, []);

	/**
	 * Request interruption of the in-progress reply (running or parked
	 * on HITL). Optimistically moves ``phase`` to ``interrupting`` so
	 * the UI can disable the Stop button; the phase reverts to
	 * ``idle`` when the backend's terminating ``ReplyEndEvent``
	 * arrives via SSE (or after a 10s safety timeout, in case that
	 * event is lost).
	 *
	 * Backend contract:
	 * - 202: interrupt was accepted (cancel signal broadcast for a
	 *   running reply, or wakeup enqueued for a parked one). The
	 *   resulting ``ReplyEndEvent`` arrives through the SSE stream and
	 *   drives the phase transition.
	 * - Idle sessions are a silent no-op at the agent layer, so
	 *   spamming this callback is safe.
	 */
	const interrupt = useCallback(async () => {
		if (!agentId || !sessionId) return;
		// Only escalate to ``interrupting`` if a reply is actually in
		// flight; if we're already idle (SSE completed just before the
		// click) leave the phase alone.
		setPhase((prev) => (prev === 'streaming' ? 'interrupting' : prev));
		clearInterruptTimer();
		clearStallTimer();
		interruptTimerRef.current = setTimeout(() => {
			interruptTimerRef.current = null;
			finalizeCurrentReply(ReplyFinishedReason.INTERRUPTED);
		}, INTERRUPT_TIMEOUT_MS);
		try {
			await sessionApi.interrupt(sessionId, agentId);
		} catch (e) {
			finalizeCurrentReply(ReplyFinishedReason.ERROR);
			setError(e as Error);
		}
	}, [agentId, sessionId, clearInterruptTimer, clearStallTimer, finalizeCurrentReply]);

	/**
	 * Confirm or deny a tool call that a *team member* is awaiting,
	 * from this leader view (design §3.6 — backend routing).
	 *
	 * The result is POSTed to the **leader** session (the
	 * ``(agentId, sessionId)`` this hook is bound to), NOT the worker.
	 * The backend resolves ``reply_id`` → worker session via the
	 * leader's pending hash and forwards the event to the worker's
	 * continuation. The client never addresses the worker directly —
	 * ``entry.worker_*`` ids are used only for local dedup / clearing.
	 *
	 * @param entry - The pending subagent HITL entry being resolved.
	 * @param toolCall - The tool call block to confirm/deny.
	 * @param confirm - Whether the user confirmed.
	 * @param rules - Optional permission rules to attach.
	 */
	const onSubagentConfirm = useCallback(
		async (
			entry: SubagentHitlEntry,
			toolCall: ToolCallBlock,
			confirm: boolean,
			rules?: ToolCallBlock['suggested_rules'],
		) => {
			if (!agentId || !sessionId) return;

			const event: UserConfirmResultEvent = {
				type: EventType.USER_CONFIRM_RESULT,
				id: crypto.randomUUID(),
				created_at: new Date().toISOString(),
				reply_id: entry.reply_id, // worker's reply_id; backend maps it
				confirm_results: [
					{ confirmed: confirm, tool_call: toolCall, rules: rules ?? null },
				],
			};

			// Optimistically clear; the backend's clear event re-confirms.
			setSubagentHitl((prev) => prev.filter((x) => hitlKey(x) !== hitlKey(entry)));

			try {
				// Post to the leader front door — backend routes to the
				// worker session (§3.6). Do NOT address the worker here.
				await chatApi.trigger({
					agent_id: agentId,
					session_id: sessionId,
					input: event,
				});
			} catch (e) {
				setError(e as Error);
			}
		},
		[agentId, sessionId],
	);

	/**
	 * Cache user input for deferred send while the agent is
	 * generating a reply. The input is held locally until the current
	 * reply ends (ReplyEndEvent), at which point it is automatically
	 * flushed to the backend.
	 *
	 * @param content - The message content blocks to hold.
	 */
	const deferSend = useCallback((content: ContentBlock[]) => {
		deferredRef.current = content;
		setDeferredInput(content);
	}, []);

	/**
	 * Cancel a deferred send before it is auto-flushed.
	 */
	const cancelDefer = useCallback(() => {
		deferredRef.current = null;
		setDeferredInput(null);
	}, []);

	return {
		msgs,
		loading,
		hasMore,
		loadingMore,
		loadMore,
		phase,
		error,
		clearError: () => setError(null),
		send,
		deferredInput,
		deferSend,
		cancelDefer,
		onUserConfirm,
		onSubagentConfirm,
		subagentHitl,
		abort,
		interrupt,
	};
}
