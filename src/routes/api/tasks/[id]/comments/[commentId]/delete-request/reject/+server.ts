import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { run, requireUser } from '$lib/server/api-utils';
import { rejectCommentDelete } from '$lib/server/comments-service';
import { emit } from '$lib/server/events';

// Löschantrag ablehnen (#1546): nur Menschen; der Kommentar bleibt.
export const POST: RequestHandler = ({ locals, params }) =>
	run(() => {
		const user = requireUser(locals);
		const { comment, task } = rejectCommentDelete(db, user, Number(params.id), Number(params.commentId));
		emit({ type: 'comment.updated', task, comment });
		return json(comment);
	});
