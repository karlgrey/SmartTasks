import { and, eq, notInArray, or, like, sql, asc, desc, type SQL } from 'drizzle-orm';
import type { Db } from './db';
import { tasks, users, comments, commentEvents, projects, statusEvents, attachments, documentTasks, routines, routineRuns } from './db/schema';
import { ServiceError } from './errors';
import type { SafeUser } from './auth';
import { deleteTaskAttachments, uploadsDir } from './attachments-service';
import { STATUSES, PRIORITIES, SIZES, CLOSED_STATUSES, isClosed, type Status, type Priority, type Size, type TaskDTO, type CommentDTO, type CommentEventDTO, type StatusEventDTO, type AttachmentDTO, type DocRefDTO, type RunStatus } from '$lib/types';
import { parseTicketQuery } from '$lib/ticket-query';
import { todayInBerlin } from '$lib/date-utils';
import { listDocRefsForTask } from './documents-service';
import { assertTaskVisible, assertProjectUsable, assertVisibleByProject, taskVisibilityCond } from './visibility';
import { assertRunLinkable, bindTaskToRun, releaseRunsOfTask, syncRunFromTask } from './routines-service';
import { toCommentDTO } from './comments-service';

export type TaskFilters = {
	assignee?: string;
	project?: number;
	location?: number;
	status?: Status;
	open?: boolean;
	today?: boolean;
	q?: string;
	limit?: number;
	offset?: number;
};

export type TaskInput = {
	title: string;
	description?: string;
	status?: Status;
	priority?: Priority | null;
	size?: Size | null;
	hours?: number | null;
	dueDate?: string | null;
	assigneeId?: number | null;
	projectId?: number | null;
	// Lauf einer Routine (#795) — nur per PATCH setz-/lösbar
	routineRunId?: number | null;
};

export function assertEnum<T extends string>(
	field: string,
	value: unknown,
	allowed: readonly T[]
): void {
	if (value !== null && value !== undefined && !allowed.includes(value as T))
		throw new ServiceError(400, `invalid ${field}: must be one of ${allowed.join(', ')}`);
}

function assertType(field: string, value: unknown, type: 'string' | 'number'): void {
	if (value !== null && value !== undefined && typeof value !== type)
		throw new ServiceError(400, `invalid ${field}: must be a ${type}`);
}

function validateEnums(input: Partial<TaskInput>): void {
	assertEnum('status', input.status, STATUSES);
	assertEnum('priority', input.priority, PRIORITIES);
	assertEnum('size', input.size, SIZES);
}

function validateTypes(input: Partial<TaskInput>): void {
	assertType('title', input.title, 'string');
	assertType('description', input.description, 'string');
	assertType('dueDate', input.dueDate, 'string');
	assertType('hours', input.hours, 'number');
	assertType('assigneeId', input.assigneeId, 'number');
	assertType('projectId', input.projectId, 'number');
	assertType('routineRunId', input.routineRunId, 'number');
}

export function assertAssigneeAllowed(
	db: Db,
	project: { ownerId: number | null } | null,
	assigneeId: number | null | undefined
): void {
	if (!project || project.ownerId === null) return;
	if (assigneeId === null || assigneeId === undefined || assigneeId === project.ownerId) return;
	const assignee = db.select().from(users).where(eq(users.id, assigneeId)).get();
	if (!assignee || assignee.type !== 'ai')
		throw new ServiceError(400, 'tasks in a private project can only be assigned to the owner or an AI user');
}

const boardOrder = [
	sql`CASE ${tasks.priority} WHEN 'Super-High' THEN 0 WHEN 'High' THEN 1 WHEN 'Medium' THEN 2 WHEN 'Low' THEN 3 ELSE 4 END`,
	sql`${tasks.dueDate} IS NULL`,
	tasks.dueDate,
	tasks.createdAt
];

const doneOrder = [sql`${tasks.completedAt} IS NULL`, desc(tasks.completedAt), desc(tasks.createdAt)];

export function listTasks(db: Db, user: SafeUser, filters: TaskFilters = {}): TaskDTO[] {
	const conds: SQL[] = [];
	if (filters.assignee !== undefined) {
		if (/^\d+$/.test(filters.assignee)) {
			conds.push(eq(tasks.assigneeId, Number(filters.assignee)));
		} else {
			const assigneeUser = db
				.select()
				.from(users)
				.where(sql`lower(${users.name}) = lower(${filters.assignee})`)
				.get();
			if (!assigneeUser) return [];
			conds.push(eq(tasks.assigneeId, assigneeUser.id));
		}
	}
	if (filters.project !== undefined) conds.push(eq(tasks.projectId, filters.project));
	if (filters.location !== undefined)
		conds.push(
			sql`${tasks.projectId} IN (SELECT ${projects.id} FROM ${projects} WHERE ${projects.locationId} = ${filters.location})`
		);
	if (filters.status) conds.push(eq(tasks.status, filters.status));
	if (filters.open) conds.push(notInArray(tasks.status, [...CLOSED_STATUSES]));
	if (filters.today) {
		// open tasks due today or earlier, "today" being Europe/Berlin-local
		conds.push(notInArray(tasks.status, [...CLOSED_STATUSES]));
		conds.push(sql`${tasks.dueDate} IS NOT NULL AND ${tasks.dueDate} <= ${todayInBerlin()}`);
	}
	if (filters.q) {
		const pattern = `%${filters.q}%`;
		const text = or(like(tasks.title, pattern), like(tasks.description, pattern))!;
		const ticket = parseTicketQuery(filters.q);
		conds.push(
			ticket
				? or(
						text,
						ticket.prefix
							? like(sql`CAST(${tasks.id} AS TEXT)`, `${ticket.digits}%`)
							: eq(tasks.id, Number(ticket.digits))
					)!
				: text
		);
	}
	const vis = taskVisibilityCond(user);
	if (vis) conds.push(vis);
	return db
		.select()
		.from(tasks)
		.where(conds.length ? and(...conds) : undefined)
		.orderBy(...(filters.status && isClosed(filters.status) ? doneOrder : boardOrder))
		.limit(filters.limit ?? -1)
		.offset(filters.offset ?? 0)
		.all();
}

export function createTask(db: Db, user: SafeUser, input: TaskInput): TaskDTO {
	validateTypes(input);
	if (!input.title?.trim()) throw new ServiceError(400, 'title is required');
	validateEnums(input);
	if (input.routineRunId !== undefined && input.routineRunId !== null)
		throw new ServiceError(400, 'invalid routineRunId: can only be set via PATCH, or POST /api/routines/:id/runs/attach');
	const project = assertProjectUsable(db, user, input.projectId);
	assertAssigneeAllowed(db, project, input.assigneeId);
	// AI users may create tasks directly in Done/Dropped: they are the creator
	// (retroactive work documentation). Setting Done on OTHERS' tasks stays
	// forbidden — see updateTask.
	const now = new Date().toISOString();
	return db.transaction((tx) => {
		const task = tx
			.insert(tasks)
			.values({
				title: input.title.trim(),
				description: input.description ?? '',
				status: input.status ?? 'Inbox',
				priority: input.priority ?? null,
				size: input.size ?? null,
				hours: input.hours ?? null,
				dueDate: input.dueDate ?? null,
				assigneeId: input.assigneeId ?? null,
				projectId: input.projectId ?? null,
				createdBy: user.id,
				createdAt: now,
				updatedAt: now,
				completedAt: input.status && isClosed(input.status) ? now : null
			})
			.returning()
			.get();
		tx.insert(statusEvents)
			.values({ taskId: task.id, userId: user.id, fromStatus: null, toStatus: task.status, createdAt: now })
			.run();
		return task;
	});
}

// One GROUP BY query for the board's lane headers — total per status under the
// same visibility rule as listTasks (private-project tasks stay hidden from
// non-owners), independent of any board filters or the Done page window.
export function getTaskCounts(db: Db, user: SafeUser): Record<Status, number> {
	const vis = taskVisibilityCond(user);
	const rows = db
		.select({ status: tasks.status, n: sql<number>`count(*)` })
		.from(tasks)
		.where(vis)
		.groupBy(tasks.status)
		.all();
	const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
	for (const row of rows) counts[row.status as Status] = Number(row.n);
	return counts;
}

export function parseTaskFilters(params: URLSearchParams): TaskFilters {
	const f: TaskFilters = {};
	const assignee = params.get('assignee');
	if (assignee) f.assignee = assignee;
	const project = params.get('project');
	if (project) f.project = Number(project);
	const location = params.get('location');
	if (location) f.location = Number(location);
	const status = params.get('status');
	if (status) f.status = status as Status;
	if (params.get('open') === 'true') f.open = true;
	if (params.get('today') === 'true') f.today = true;
	const q = params.get('q');
	if (q) f.q = q;
	const limit = params.get('limit');
	if (limit) f.limit = Number(limit);
	const offset = params.get('offset');
	if (offset) f.offset = Number(offset);
	return f;
}

export function getTask(
	db: Db,
	user: SafeUser,
	id: number
): TaskDTO & {
	comments: CommentDTO[];
	commentEvents: CommentEventDTO[];
	statusEvents: StatusEventDTO[];
	attachments: AttachmentDTO[];
	documents: DocRefDTO[];
	routine: { id: number; title: string } | null;
	routineRun: { id: number; due: string; status: RunStatus } | null;
} {
	const task = db.select().from(tasks).where(eq(tasks.id, id)).get();
	if (!task) throw new ServiceError(404, 'task not found');
	assertTaskVisible(db, user, task);
	const taskComments = db
		.select()
		.from(comments)
		.where(eq(comments.taskId, id))
		.orderBy(asc(comments.createdAt))
		.all();
	const cEvents = db
		.select()
		.from(commentEvents)
		.where(eq(commentEvents.taskId, id))
		.orderBy(asc(commentEvents.createdAt), asc(commentEvents.id))
		.all();
	const events = db
		.select()
		.from(statusEvents)
		.where(eq(statusEvents.taskId, id))
		.orderBy(asc(statusEvents.createdAt), asc(statusEvents.id))
		.all();
	const taskAttachments = db
		.select()
		.from(attachments)
		.where(eq(attachments.taskId, id))
		.orderBy(asc(attachments.id))
		.all();
	let routine: { id: number; title: string } | null = null;
	let routineRun: { id: number; due: string; status: RunStatus } | null = null;
	if (task.routineRunId !== null) {
		const run = db.select().from(routineRuns).where(eq(routineRuns.id, task.routineRunId)).get();
		const r = run ? db.select().from(routines).where(eq(routines.id, run.routineId)).get() : undefined;
		if (run && r) {
			try {
				assertVisibleByProject(db, user, r.projectId, 'routine not found');
				routine = { id: r.id, title: r.title };
				routineRun = { id: run.id, due: run.due, status: run.status };
			} catch {
				// routine in a foreign private project: stays hidden
			}
		}
	}
	return {
		...task,
		routine,
		routineRun,
		comments: taskComments.map(toCommentDTO),
		commentEvents: cEvents,
		statusEvents: events,
		attachments: taskAttachments,
		documents: listDocRefsForTask(db, user, id)
	};
}

const UPDATABLE = [
	'title', 'description', 'status', 'priority', 'size', 'hours',
	'dueDate', 'assigneeId', 'projectId'
] as const; // routineRunId is handled separately (bindTaskToRun)

export function updateTask(
	db: Db,
	user: SafeUser,
	id: number,
	patch: Partial<TaskInput>
): TaskDTO {
	const existing = db.select().from(tasks).where(eq(tasks.id, id)).get();
	if (!existing) throw new ServiceError(404, 'task not found');
	// visibility before payload validation: a foreign-private task must 404
	// even for a malformed patch, or its existence leaks via a 400 instead
	assertTaskVisible(db, user, existing);
	validateTypes(patch);
	validateEnums(patch);
	if (patch.title !== undefined && !patch.title.trim())
		throw new ServiceError(400, 'title is required');
	// fail-closed only applies to a caller-supplied projectId; the task's
	// existing project is loaded neutrally (fail-open, like assertTaskVisible)
	// and used only for the assignee rule below
	const project = 'projectId' in patch
		? assertProjectUsable(db, user, patch.projectId)
		: existing.projectId !== null
			? (db.select().from(projects).where(eq(projects.id, existing.projectId)).get() ?? null)
			: null;
	const effectiveAssignee = 'assigneeId' in patch ? (patch.assigneeId ?? null) : existing.assigneeId;
	assertAssigneeAllowed(db, project, effectiveAssignee);
	if (patch.status && isClosed(patch.status) && user.type === 'ai' && existing.createdBy !== user.id)
		throw new ServiceError(403, 'AI users can only set Done or Dropped on tasks they created');

	const linkRun = 'routineRunId' in patch;
	if (linkRun) assertRunLinkable(db, user, id, patch.routineRunId ?? null);

	const now = new Date().toISOString();
	const next: Record<string, unknown> = { updatedAt: now };
	for (const key of UPDATABLE) {
		if (key in patch) next[key] = patch[key];
	}
	const statusChanged = !!patch.status && patch.status !== existing.status;
	if (statusChanged) {
		// completedAt = when the task was closed (done or dropped, #801)
		next.completedAt = isClosed(patch.status!) ? now : null;
	}
	if (linkRun) next.routineRunId = patch.routineRunId ?? null;
	return db.transaction((tx) => {
		const task = tx.update(tasks).set(next).where(eq(tasks.id, id)).returning().get();
		if (statusChanged)
			tx.insert(statusEvents)
				.values({ taskId: id, userId: user.id, fromStatus: existing.status, toStatus: patch.status!, createdAt: now })
				.run();
		if (linkRun) bindTaskToRun(tx, id, patch.routineRunId ?? null, task);
		else if (statusChanged) syncRunFromTask(tx, id, patch.status!, now);
		return task;
	});
}

export function deleteTask(db: Db, user: SafeUser, id: number, uploadsPath = uploadsDir()): TaskDTO {
	const existing = db.select().from(tasks).where(eq(tasks.id, id)).get();
	if (!existing) throw new ServiceError(404, 'task not found');
	assertTaskVisible(db, user, existing);
	if (user.type === 'ai') throw new ServiceError(403, 'AI users cannot delete tasks');
	// attachment rows must go before the task row (FK); file unlink is best-effort
	deleteTaskAttachments(db, id, uploadsPath);
	db.transaction((tx) => {
		releaseRunsOfTask(tx, id);
		tx.delete(documentTasks).where(eq(documentTasks.taskId, id)).run();
		tx.delete(comments).where(eq(comments.taskId, id)).run();
		tx.delete(commentEvents).where(eq(commentEvents.taskId, id)).run();
		tx.delete(statusEvents).where(eq(statusEvents.taskId, id)).run();
		tx.delete(tasks).where(eq(tasks.id, id)).run();
	});
	return existing;
}
