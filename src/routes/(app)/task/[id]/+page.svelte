<script lang="ts">
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import { api } from '$lib/client/api';
	import { board } from '$lib/client/board.svelte';
	import { renderMarkdown } from '$lib/client/markdown';
	import { downscaleImage } from '$lib/client/image';
	import { BOARD_STATUSES, PRIORITIES, SIZES } from '$lib/types';
	import { formatBerlin } from '$lib/date-utils';
	import type { TaskDTO, CommentDTO, CommentEventDTO, Status, Priority, Size, StatusEventDTO, AttachmentDTO, DocRefDTO, DocumentDTO } from '$lib/types';

	type Detail = TaskDTO & {
		comments: CommentDTO[];
		commentEvents: CommentEventDTO[];
		statusEvents: StatusEventDTO[];
		attachments: AttachmentDTO[];
		documents: DocRefDTO[];
		routine?: { id: number; title: string } | null;
		routineRun?: { id: number; due: string; status: string } | null;
	};

	let detail = $state<Detail | null>(null);
	let commentBody = $state('');
	let editingDescription = $state(false);
	let confirmDelete = $state(false);
	let confirmPhotoDelete = $state<number | null>(null);
	let confirmCommentDelete = $state<number | null>(null);
	let closing = $state(false);
	let dropping = $state(false);
	let dropReason = $state('');

	const id = $derived(Number(page.params.id));

	const locationName = $derived.by(() => {
		const project = board.projects.find((p) => p.id === detail?.projectId);
		const loc = project ? board.locations.find((l) => l.id === project.locationId) : undefined;
		return loc?.name ?? '—';
	});

	$effect(() => {
		const current = id;
		detail = null;
		confirmDelete = false;
		confirmCommentDelete = null;
		closing = false;
		dropping = false;
		dropReason = '';
		api<Detail>(`/api/tasks/${current}`)
			.then((d) => {
				if (current === id) detail = d;
			})
			.catch((e) => {
				if (current === id) {
					board.toast((e as Error).message);
					close();
				}
			});
	});

	// Remote-delete signal. Guards matter: `closing` makes this run-once — close()
	// reads page.url, which otherwise becomes a dependency of this effect, and every
	// navigation attempt re-runs it while the condition still holds (toast flood +
	// navigation loop). Consuming the signal keeps it from lingering in the store.
	$effect(() => {
		if (!closing && board.lastDeletedId === id) {
			closing = true;
			board.lastDeletedId = null;
			board.toast('Task was deleted');
			close();
		}
	});

	// Remote comment delete (#1370): another tab/user removed a comment of this task.
	$effect(() => {
		const sig = board.lastDeletedComment;
		if (!sig || sig.taskId !== id) return;
		board.lastDeletedComment = null;
		if (detail) detail.comments = detail.comments.filter((c) => c.id !== sig.commentId);
		reloadDetail(); // keeps the history (comment events) in sync
	});

	// Remote comment update (#1546): delete request filed/withdrawn/rejected.
	$effect(() => {
		const sig = board.lastUpdatedComment;
		if (!sig || sig.taskId !== id) return;
		board.lastUpdatedComment = null;
		reloadDetail();
	});

	function reloadDetail() {
		const current = id;
		api<Detail>(`/api/tasks/${current}`)
			.then((d) => {
				if (current === id) detail = d;
			})
			.catch(() => {});
	}

	function close() {
		goto(`/${page.url.search}`, { noScroll: true });
	}

	async function save(patch: Partial<TaskDTO>) {
		await board.patchTask(id, patch);
		const saved = board.tasks.find((t) => t.id === id);
		if (detail && saved) detail = { ...detail, ...saved };
		if ('status' in patch) {
			const current = id;
			api<Detail>(`/api/tasks/${current}`)
				.then((d) => {
					if (current === id) detail = d;
				})
				.catch(() => {});
		}
	}

	// Verwerfen (#801): Pflicht-Grund wird als Kommentar „Verworfen: <Grund>"
	// gespeichert — erst nachdem der Status wirklich auf Dropped steht.
	async function drop() {
		const reason = dropReason.trim();
		if (!reason) return;
		const current = id;
		await board.patchTask(current, { status: 'Dropped' });
		if (board.tasks.find((t) => t.id === current)?.status !== 'Dropped') return; // rolled back, toast shown
		try {
			await api<CommentDTO>(`/api/tasks/${current}/comments`, {
				method: 'POST',
				body: JSON.stringify({ body: `Verworfen: ${reason}` })
			});
		} catch (err) {
			board.toast((err as Error).message);
		}
		dropping = false;
		dropReason = '';
		api<Detail>(`/api/tasks/${current}`)
			.then((d) => {
				if (current === id) detail = d;
			})
			.catch(() => {});
	}

	async function addComment(e: SubmitEvent) {
		e.preventDefault();
		if (!commentBody.trim()) return;
		try {
			const comment = await api<CommentDTO>(`/api/tasks/${id}/comments`, {
				method: 'POST',
				body: JSON.stringify({ body: commentBody })
			});
			detail?.comments.push(comment);
			commentBody = '';
		} catch (err) {
			board.toast((err as Error).message);
		}
	}

	// Two-step confirm like photos/tasks: first click arms, second click deletes (#1370).
	async function removeComment(commentId: number) {
		if (confirmCommentDelete !== commentId) {
			confirmCommentDelete = commentId;
			return;
		}
		confirmCommentDelete = null;
		try {
			await api(`/api/tasks/${id}/comments/${commentId}`, { method: 'DELETE' });
			if (detail) detail.comments = detail.comments.filter((c) => c.id !== commentId);
		} catch (err) {
			board.toast((err as Error).message);
		}
	}

	// Löschantrag einer KI (#1546): Mensch bestätigt (Kommentar wird gelöscht) oder lehnt ab.
	async function confirmDeleteRequest(commentId: number) {
		try {
			await api(`/api/tasks/${id}/comments/${commentId}/delete-request/confirm`, { method: 'POST' });
			if (detail) detail.comments = detail.comments.filter((c) => c.id !== commentId);
			reloadDetail();
		} catch (err) {
			board.toast((err as Error).message);
		}
	}

	async function rejectDeleteRequest(commentId: number) {
		try {
			await api(`/api/tasks/${id}/comments/${commentId}/delete-request/reject`, { method: 'POST' });
			reloadDetail();
		} catch (err) {
			board.toast((err as Error).message);
		}
	}

	async function uploadPhotos(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const files = [...(input.files ?? [])];
		input.value = '';
		for (const f of files) {
			try {
				const form = new FormData();
				if (f.type.startsWith('image/')) {
					const blob = await downscaleImage(f);
					form.append('file', blob, f.name.replace(/\.[^.]*$/, '') + '.jpg');
				} else {
					// Non-image attachments (PDF, docx, xlsx, …) go up unmodified — only
					// photos get the canvas downscale.
					form.append('file', f, f.name);
				}
				const res = await fetch(`/api/tasks/${id}/attachments`, { method: 'POST', body: form });
				if (!res.ok)
					throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
				detail?.attachments.push(await res.json());
			} catch (err) {
				board.toast((err as Error).message);
			}
		}
	}

	const FILE_ICONS: Record<string, string> = {
		'application/pdf': '📄',
		'text/plain': '📝',
		'text/csv': '📊',
		'application/zip': '🗜️',
		'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '📃',
		'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '📈'
	};
	const fileIcon = (mime: string) => FILE_ICONS[mime] ?? '📎';

	function formatSize(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}

	async function removePhoto(attId: number) {
		if (confirmPhotoDelete !== attId) {
			confirmPhotoDelete = attId;
			return;
		}
		confirmPhotoDelete = null;
		try {
			await api(`/api/attachments/${attId}`, { method: 'DELETE' });
			if (detail) detail.attachments = detail.attachments.filter((a) => a.id !== attId);
		} catch (err) {
			board.toast((err as Error).message);
		}
	}

	let allDocs = $state<DocumentDTO[]>([]);
	const linkableDocs = $derived(allDocs.filter((d) => !detail?.documents.some((ld) => ld.id === d.id)));

	async function ensureDocs() {
		if (allDocs.length === 0) allDocs = await api<DocumentDTO[]>('/api/documents');
	}

	async function linkDoc(documentId: number) {
		if (!documentId || !detail) return;
		try {
			await api(`/api/tasks/${id}/documents`, {
				method: 'POST',
				body: JSON.stringify({ documentId })
			});
			const linked = allDocs.find((d) => d.id === documentId);
			if (linked && detail) detail.documents = [...detail.documents, { id: linked.id, title: linked.title }];
		} catch (err) {
			board.toast((err as Error).message);
		}
	}

	async function unlinkDoc(documentId: number) {
		if (!detail) return;
		try {
			await api(`/api/tasks/${id}/documents/${documentId}`, { method: 'DELETE' });
			detail.documents = detail.documents.filter((d) => d.id !== documentId);
		} catch (err) {
			board.toast((err as Error).message);
		}
	}

	const userName = (uid: number | null) =>
		board.users.find((u) => u.id === uid)?.name ?? '—';
	const fmt = formatBerlin;

	// Status- und Kommentar-Ereignisse gemeinsam, chronologisch (#1546).
	const commentEventText = (ev: CommentEventDTO) => {
		const n = `Kommentar #${ev.commentId}`;
		switch (ev.action) {
			case 'delete_requested':
				return `Löschantrag ${n}: „${ev.reason ?? ''}"`;
			case 'delete_withdrawn':
				return `Löschantrag ${n} zurückgezogen`;
			case 'delete_confirmed':
				return `${n} gelöscht (Löschantrag bestätigt)`;
			case 'delete_rejected':
				return `Löschantrag ${n} abgelehnt`;
		}
	};
	const history = $derived(
		detail
			? [
					...detail.statusEvents.map((ev) => ({
						key: `s${ev.id}`,
						at: ev.createdAt,
						id: ev.id,
						text: `${ev.fromStatus ? `${ev.fromStatus} → ` : '→ '}${ev.toStatus}`,
						userId: ev.userId
					})),
					...(detail.commentEvents ?? []).map((ev) => ({
						key: `c${ev.id}`,
						at: ev.createdAt,
						id: ev.id,
						text: commentEventText(ev),
						userId: ev.userId
					}))
				].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.key < b.key ? -1 : 1))
			: []
	);

	function autosize(el: HTMLTextAreaElement) {
		const resize = () => {
			el.style.height = 'auto';
			el.style.height = `${el.scrollHeight}px`;
		};
		resize();
		el.addEventListener('input', resize);
		return { destroy: () => el.removeEventListener('input', resize) };
	}
</script>

<svelte:window onkeydown={(e) => e.key === 'Escape' && close()} />

<div
	class="overlay"
	onclick={close}
	role="presentation"
	aria-label="Close panel"
></div>

<aside class="panel">
	{#if detail}
		<header>
			<span class="task-id">#{detail.id}</span>
			<textarea
				class="title"
				rows="1"
				use:autosize
				value={detail.title}
				onchange={(e) => save({ title: e.currentTarget.value })}
				onkeydown={(e) => {
					if (e.key === 'Enter') {
						e.preventDefault();
						e.currentTarget.blur();
					}
				}}
			></textarea>
			<button class="close" onclick={close} aria-label="Close">×</button>
		</header>
		{#if detail.routine}
			<p class="routine-line">
				↻ Routine: <a href={`/routines/${detail.routine.id}`}>{detail.routine.title}</a>
				{#if detail.routineRun}<span class="routine-run">· Lauf {detail.routineRun.due} · {detail.routineRun.status}</span>{/if}
			</p>
		{/if}

		<div class="fields">
			<label>Status
				<select
					value={detail.status}
					onchange={(e) => save({ status: e.currentTarget.value as Status })}
				>
					{#each BOARD_STATUSES as s (s)}<option>{s}</option>{/each}
					<!-- Dropped only via „Verwerfen" (Pflicht-Grund); shown here only to display it -->
					{#if detail.status === 'Dropped'}<option>Dropped</option>{/if}
				</select>
			</label>
			<label>Priority
				<select
					value={detail.priority ?? ''}
					onchange={(e) => save({ priority: (e.currentTarget.value || null) as Priority | null })}
				>
					<option value="">—</option>
					{#each PRIORITIES as p (p)}<option>{p}</option>{/each}
				</select>
			</label>
			<label>Size
				<select
					value={detail.size ?? ''}
					onchange={(e) => save({ size: (e.currentTarget.value || null) as Size | null })}
				>
					<option value="">—</option>
					{#each SIZES as s (s)}<option>{s}</option>{/each}
				</select>
			</label>
			<label>Assignee
				<select
					value={detail.assigneeId ?? ''}
					onchange={(e) => save({ assigneeId: e.currentTarget.value ? Number(e.currentTarget.value) : null })}
				>
					<option value="">—</option>
					{#each board.users as u (u.id)}<option value={u.id} data-user-id={u.id}>{u.name}</option>{/each}
				</select>
			</label>
			<label>Project
				<select
					value={detail.projectId ?? ''}
					onchange={(e) => save({ projectId: e.currentTarget.value ? Number(e.currentTarget.value) : null })}
				>
					<option value="">—</option>
					{#each board.projects.filter((p) => !p.archived) as p (p.id)}<option value={p.id}>{p.ownerId != null ? `🔒 ${p.name}` : p.name}</option>{/each}
				</select>
			</label>
			<label>Location
				<input type="text" value={locationName} readonly tabindex="-1" />
			</label>
			<label>Due date
				<input
					type="date"
					value={detail.dueDate ?? ''}
					onchange={(e) => save({ dueDate: e.currentTarget.value || null })}
				/>
			</label>
			<label>Hours
				<input
					type="number"
					step="0.25"
					min="0"
					value={detail.hours ?? ''}
					onchange={(e) => save({ hours: e.currentTarget.value ? Number(e.currentTarget.value) : null })}
				/>
			</label>
		</div>

		{#if detail.status !== 'Dropped'}
			<section class="drop">
				{#if dropping}
					<form
						onsubmit={(e) => {
							e.preventDefault();
							drop();
						}}
					>
						<input
							type="text"
							bind:value={dropReason}
							placeholder="Grund (ein Satz)"
							aria-label="Grund fürs Verwerfen"
							required
						/>
						<button type="submit" class="confirm" disabled={!dropReason.trim()}>Verwerfen</button>
						<button type="button" class="ghost" onclick={() => ((dropping = false), (dropReason = ''))}>
							Abbrechen
						</button>
					</form>
				{:else}
					<button class="ghost" onclick={() => (dropping = true)}>⊘ Verwerfen</button>
				{/if}
			</section>
		{/if}

		<section class="description">
			{#if editingDescription}
				<textarea
					class="description-edit"
					value={detail.description}
					onblur={(e) => {
						save({ description: e.currentTarget.value });
						editingDescription = false;
					}}
				></textarea>
			{:else if detail.description}
				<!-- Non-empty description: text stays plainly selectable/copyable — editing
				     starts only via the explicit Edit button (#477), never via a click on the text. -->
				<div class="description-actions">
					<button class="ghost" aria-label="Edit description" onclick={() => (editingDescription = true)}>
						Edit
					</button>
				</div>
				<div class="rendered">
					{@html renderMarkdown(detail.description)}
				</div>
			{:else}
				<div
					class="rendered"
					onclick={() => (editingDescription = true)}
					onkeydown={(e) => e.key === 'Enter' && (editingDescription = true)}
					role="button"
					tabindex="0"
				>
					<span class="hint">Add a description…</span>
				</div>
			{/if}
		</section>

		<section class="photos">
			<h3>Photos &amp; Files</h3>
			<div class="strip">
				{#each detail.attachments as a (a.id)}
					{#if a.mime.startsWith('image/')}
						<div class="thumb">
							<a href={`/api/attachments/${a.id}`} target="_blank" rel="noopener">
								<img src={`/api/attachments/${a.id}`} alt={a.filename} loading="lazy" />
							</a>
							<button class="remove" aria-label="Delete photo" onclick={() => removePhoto(a.id)}>
								{confirmPhotoDelete === a.id ? 'Del?' : '×'}
							</button>
						</div>
					{:else}
						<div class="thumb file">
							<a class="file-link" href={`/api/attachments/${a.id}`} download={a.filename}>
								<span class="file-icon" aria-hidden="true">{fileIcon(a.mime)}</span>
								<span class="file-name">{a.filename}</span>
								<span class="file-size">{formatSize(a.size)}</span>
							</a>
							<button class="remove" aria-label="Delete attachment" onclick={() => removePhoto(a.id)}>
								{confirmPhotoDelete === a.id ? 'Del?' : '×'}
							</button>
						</div>
					{/if}
				{/each}
				<label class="add" aria-label="Add photos">
					+
					<input
						type="file"
						accept="image/*,application/pdf,text/plain,text/csv,application/zip,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.pdf,.txt,.csv,.zip,.docx,.xlsx"
						multiple
						hidden
						onchange={uploadPhotos}
					/>
				</label>
			</div>
		</section>

		<section class="docs">
			<h3>Docs</h3>
			{#each detail.documents as d (d.id)}
				<div class="doc-row">
					<a href={`/docs/${d.id}`}>{d.title}</a>
					<button class="unlink" aria-label="Unlink doc" onclick={() => unlinkDoc(d.id)}>×</button>
				</div>
			{/each}
			<select
				aria-label="Link a doc"
				onfocus={ensureDocs}
				onchange={(e) => {
					linkDoc(Number(e.currentTarget.value));
					e.currentTarget.value = '';
				}}
			>
				<option value="">+ Link a doc…</option>
				{#each linkableDocs as d (d.id)}
					<option value={d.id}>{d.title}</option>
				{/each}
			</select>
		</section>

		<section class="comments">
			<h3>Comments</h3>
			{#each detail.comments as c (c.id)}
				<article class:delete-requested={!!c.deleteRequest}>
					<header>
						<span>
							{userName(c.authorId)} · {fmt(c.createdAt)}
							{#if c.deleteRequest}<span class="pill-delete">Löschantrag</span>{/if}
						</span>
						<button
							type="button"
							class="comment-delete"
							class:armed={confirmCommentDelete === c.id}
							aria-label="Delete comment"
							title="Delete comment"
							onclick={() => removeComment(c.id)}
						>
							{confirmCommentDelete === c.id ? 'Really delete?' : '🗑'}
						</button>
					</header>
					<div class="rendered">{@html renderMarkdown(c.body)}</div>
					{#if c.deleteRequest}
						<div class="delete-request">
							<div>
								Begründung: {c.deleteRequest.reason} · {userName(c.deleteRequest.requestedBy)} · {fmt(c.deleteRequest.requestedAt)}
							</div>
							<div class="delete-request-actions">
								<button type="button" class="dr-confirm" onclick={() => confirmDeleteRequest(c.id)}>
									Löschen bestätigen
								</button>
								<button type="button" class="dr-reject" onclick={() => rejectDeleteRequest(c.id)}>
									Ablehnen
								</button>
							</div>
						</div>
					{/if}
				</article>
			{/each}
			<form onsubmit={addComment}>
				<textarea bind:value={commentBody} placeholder="Add a comment… (Markdown)"></textarea>
				<button type="submit">Comment</button>
			</form>
		</section>

		<footer class="meta">
			<div>Created by {userName(detail.createdBy)} · {fmt(detail.createdAt)}</div>
			<div class="history">
				{#if detail.statusEvents.length === 0 && detail.completedAt}
					<div>Completed · {fmt(detail.completedAt)}</div>
				{/if}
				{#each history as ev (ev.key)}
					<div>{ev.text} · {userName(ev.userId)} · {fmt(ev.at)}</div>
				{/each}
			</div>
			<button
				class="delete"
				onclick={async () => {
					if (!confirmDelete) {
						confirmDelete = true;
						return;
					}
					if (await board.deleteTask(id)) {
						closing = true; // self-delete: suppress the remote-delete effect during unmount
						close();
					}
				}}
			>
				{confirmDelete ? 'Really delete?' : 'Delete task'}
			</button>
		</footer>
	{/if}
</aside>

<style>
	.routine-line {
		margin: 4px 0 8px;
		font-size: 13px;
	}
	.routine-line a {
		color: var(--accent);
	}
	.routine-run {
		color: var(--muted);
	}
	.overlay {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.25);
		border: 0;
		z-index: 10;
	}
	.panel {
		position: fixed;
		top: 0;
		right: 0;
		bottom: 0;
		width: min(480px, 95vw);
		background: var(--surface);
		border-left: 1px solid var(--border);
		box-shadow: -8px 0 24px rgba(0, 0, 0, 0.12);
		z-index: 11;
		overflow-y: auto;
		/* padding-top hält das Close-X unterhalb der FilterBar-Zeile: sonst liegt
		   es exakt über dem Logout-Button und ein Doppelklick aufs X loggt aus (#453) */
		padding: 30px 18px 18px;
		display: grid;
		gap: 16px;
		align-content: start;
	}
	header {
		display: flex;
		gap: 8px;
		align-items: flex-start;
	}
	.title {
		flex: 1;
		font-family: inherit;
		font-size: 17px;
		font-weight: 600;
		line-height: 1.35;
		border: 0;
		border-radius: 0;
		padding: 4px;
		min-width: 0;
		min-height: 0;
		resize: none;
		overflow: hidden;
		background: none;
		color: inherit;
	}
	.title:focus {
		outline: 1px solid var(--accent);
		border-radius: 4px;
	}
	.close {
		border: 0;
		background: none;
		font-size: 22px;
		line-height: 1;
		padding: 4px 2px;
		cursor: pointer;
		color: var(--muted);
	}
	.fields {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
		gap: 10px;
	}
	label {
		display: grid;
		gap: 4px;
		font-size: 12px;
		color: var(--muted);
	}
	select,
	input[type='date'],
	input[type='number'] {
		padding: 6px 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		max-width: 100%;
		width: 100%;
	}
	textarea {
		width: 100%;
		min-height: 90px;
		padding: 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		resize: vertical;
	}
	.rendered {
		padding: 8px;
		border-radius: 6px;
		cursor: text;
		overflow-wrap: anywhere;
	}
	.rendered:hover {
		background: var(--bg);
	}
	.hint {
		color: var(--muted);
	}
	.drop form {
		display: flex;
		gap: 6px;
		align-items: center;
	}
	.drop input {
		flex: 1;
		min-width: 0;
		padding: 6px 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
	}
	.drop button {
		padding: 6px 10px;
		font-size: 12px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: none;
		color: var(--muted);
		cursor: pointer;
		white-space: nowrap;
	}
	.drop button.confirm {
		background: var(--muted);
		border-color: var(--muted);
		color: #fff;
	}
	.drop button.confirm:disabled {
		opacity: 0.5;
		cursor: default;
	}
	.description-actions {
		display: flex;
		justify-content: flex-end;
	}
	.description-actions .ghost {
		padding: 4px 10px;
		font-size: 12px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: none;
		color: var(--accent);
		cursor: pointer;
	}
	.description-actions .ghost:hover {
		background: var(--bg);
	}
	.description-edit {
		min-height: 180px;
	}
	.comments {
		display: grid;
		gap: 10px;
	}
	.comments h3,
	.photos h3,
	.docs h3 {
		margin: 0;
		font-size: 13px;
	}
	.docs {
		display: grid;
		gap: 6px;
	}
	.doc-row {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.doc-row a {
		color: var(--accent);
		text-decoration: none;
		overflow-wrap: anywhere;
	}
	.docs .unlink {
		margin-left: auto;
		background: none;
		color: var(--muted);
		border: 1px solid var(--border);
		border-radius: 6px;
		padding: 0 8px;
		cursor: pointer;
	}
	.docs select {
		padding: 6px 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		justify-self: start;
	}
	.photos {
		display: grid;
		gap: 8px;
	}
	.photos .strip {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 8px;
	}
	.thumb {
		position: relative;
		aspect-ratio: 4 / 3;
	}
	.thumb img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		border-radius: 6px;
		border: 1px solid var(--border);
		display: block;
	}
	.thumb.file {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 4px;
		padding: 6px;
		border-radius: 6px;
		border: 1px solid var(--border);
		overflow: hidden;
	}
	.file-link {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
		width: 100%;
		color: inherit;
		text-decoration: none;
		overflow: hidden;
	}
	.file-icon {
		font-size: 26px;
		line-height: 1;
	}
	.file-name {
		font-size: 11px;
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.file-size {
		font-size: 10px;
		color: var(--muted);
	}
	.thumb .remove {
		position: absolute;
		top: -6px;
		right: -6px;
		border: 1px solid var(--border);
		background: var(--surface);
		border-radius: 10px;
		min-width: 20px;
		height: 20px;
		font-size: 11px;
		line-height: 1;
		cursor: pointer;
		color: var(--muted);
		padding: 0 4px;
	}
	.add {
		width: 72px;
		height: 72px;
		display: grid;
		place-items: center;
		border: 1px dashed var(--border);
		border-radius: 6px;
		font-size: 22px;
		color: var(--muted);
		cursor: pointer;
	}
	.comments article {
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 8px 10px;
		overflow-wrap: anywhere;
	}
	.comments article header {
		font-size: 12px;
		color: var(--muted);
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 8px;
	}
	.comments article header .comment-delete {
		padding: 0 2px;
		border: 0;
		background: none;
		color: var(--muted);
		font-size: 12px;
		cursor: pointer;
		opacity: 0.6;
	}
	.comments article header .comment-delete:hover,
	.comments article header .comment-delete.armed {
		opacity: 1;
		color: var(--danger);
	}
	.comments article.delete-requested {
		border-left: 4px solid var(--danger);
		background: color-mix(in srgb, var(--danger) 7%, transparent);
	}
	.pill-delete {
		display: inline-block;
		margin-left: 6px;
		padding: 0 8px;
		border-radius: 999px;
		background: var(--danger);
		color: #fff;
		font-size: 11px;
		font-weight: 600;
	}
	.delete-request {
		margin-top: 6px;
		display: grid;
		gap: 6px;
		font-size: 13px;
	}
	.delete-request-actions {
		display: flex;
		gap: 8px;
	}
	.comments button.dr-confirm {
		justify-self: auto;
		background: var(--danger);
		color: #fff;
	}
	.comments button.dr-reject {
		justify-self: auto;
		background: none;
		border: 1px solid var(--border);
		color: var(--text);
	}
	.comments form {
		display: grid;
		gap: 6px;
	}
	.comments button {
		justify-self: end;
		padding: 6px 14px;
		border: 0;
		border-radius: 6px;
		background: var(--accent);
		color: #fff;
		cursor: pointer;
	}
	.task-id {
		color: var(--muted);
		font-size: 13px;
		white-space: nowrap;
		padding-top: 8px;
	}
	input[readonly] {
		padding: 6px 8px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--bg);
		color: var(--muted);
	}
	.meta {
		font-size: 12px;
		color: var(--muted);
		display: grid;
		gap: 6px;
		justify-items: start;
	}
	.history {
		display: grid;
		gap: 2px;
	}
	.delete {
		border: 0;
		background: none;
		color: var(--danger);
		cursor: pointer;
		padding: 0;
		font-size: 12px;
	}
	@media (max-width: 767px) {
		.panel {
			width: 100vw;
			border-left: 0;
		}
		.fields {
			grid-template-columns: 1fr;
		}
		select,
		input[type='date'],
		input[type='number'] {
			min-height: 44px;
		}
	}
</style>
