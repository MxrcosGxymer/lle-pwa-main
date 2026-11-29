import type { APIRoute } from 'astro';
import { verifyActaRequest } from '../../../../lib/acta-auth';
import { ensureActaTables } from '../../../../lib/acta-sync';
import { getDb } from '../../../../lib/runtime';

export const prerender = false;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
	});
}

export const GET: APIRoute = async ({ request, cookies }) => {
	const auth = await verifyActaRequest(request, cookies);
	if (!auth.valid) {
		return json({ error: 'No autenticado' }, 401);
	}

	await ensureActaTables();
	const db = getDb();

	const [gamesRes, matchesRes] = await Promise.all([
		db.prepare('SELECT id, locked, summary, match_id FROM acta_games').all(),
		db
			.prepare(
				`SELECT m.id, m.status, m.home_score, m.away_score,
				        ht.name AS home_name, at.name AS away_name
				 FROM matches m
				 JOIN teams ht ON ht.id = m.home_team_id
				 JOIN teams at ON at.id = m.away_team_id
				 WHERE m.status IN ('finished', 'forfeit')`,
			)
			.all(),
	]);

	const rows = gamesRes.results as unknown as {
		id: string;
		locked: number;
		summary: string;
		match_id: number | null;
	}[];

	const byId = new Map<string, { id: string; locked: boolean; summary: Record<string, unknown> }>();
	for (const r of rows) {
		let summary: Record<string, unknown> = {};
		try {
			summary = JSON.parse(r.summary || '{}') as Record<string, unknown>;
		} catch {
			summary = {};
		}
		byId.set(r.id, { id: r.id, locked: Boolean(r.locked), summary });
	}

	const finishedMatches = matchesRes.results as unknown as {
		id: number;
		status: string;
		home_score: number | null;
		away_score: number | null;
		home_name: string;
		away_name: string;
	}[];

	for (const m of finishedMatches) {
		const gid = `m${m.id}`;
		if (!byId.has(gid)) {
			byId.set(gid, {
				id: gid,
				locked: true,
				summary: {
					teams: [m.home_name, m.away_name],
					score: [m.home_score ?? 0, m.away_score ?? 0],
					period: 4,
					clock: 0,
					locked: true,
					started: true,
				},
			});
		}
	}

	return json([...byId.values()]);
};
