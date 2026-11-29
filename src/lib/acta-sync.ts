import { clearResultStatements, getAdminMatch, getTeamPlayers, recomputeStandings } from './db';
import { getDb } from './runtime';

export interface ActaPlayerPayload {
	number: string | number;
	name: string;
	points: number;
	fg2: number;
	fg3: number;
	ftm: number;
	fta: number;
	fouls: number;
	played?: boolean;
}

export interface QuarterPayload {
	q1?: number | null;
	q2?: number | null;
	q3?: number | null;
	q4?: number | null;
	ot1?: number | null;
	ot2?: number | null;
	ot3?: number | null;
}

export interface ActaSyncPayload {
	matchId?: number | null;
	week?: number | null;
	homeTeam?: string;
	awayTeam?: string;
	mode: 'live' | 'final' | 'reset';
	actaGameId?: string;
	homeScore: number;
	awayScore: number;
	period?: number;
	clockMs?: number;
	shotSec?: number | null;
	quarters?: {
		home?: QuarterPayload;
		away?: QuarterPayload;
	};
	players?: {
		home?: ActaPlayerPayload[];
		away?: ActaPlayerPayload[];
		meta?: Record<string, unknown>;
	};
	pbp?: unknown[];
	observations?: string | null;
}

export type ActaSyncResult =
	| {
			ok: true;
			mode: 'live' | 'final' | 'reset';
			matchId: number;
			resolvedBy: 'matchId' | 'week+teams';
			homeScore?: number;
			awayScore?: number;
			createdPlayers?: { teamId: number; id: number; name: string; number: string | null }[];
	  }
	| {
			ok: false;
			error: string;
			status: number;
	  };

let actaTablesReady = false;

export async function ensureActaTables(): Promise<void> {
	if (actaTablesReady) return;
	const db = getDb();
	await db.batch([
		db.prepare(
			`CREATE TABLE IF NOT EXISTS acta_league (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				data TEXT NOT NULL,
				updated_at TEXT NOT NULL DEFAULT (datetime('now'))
			)`,
		),
		db.prepare(
			`CREATE TABLE IF NOT EXISTS acta_games (
				id TEXT PRIMARY KEY,
				token TEXT UNIQUE,
				match_id INTEGER REFERENCES matches(id) ON DELETE SET NULL,
				state TEXT NOT NULL,
				summary TEXT NOT NULL,
				locked INTEGER NOT NULL DEFAULT 0,
				updated_at TEXT NOT NULL DEFAULT (datetime('now'))
			)`,
		),
		db.prepare(
			`CREATE TABLE IF NOT EXISTS acta_audit_log (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				game_id TEXT NOT NULL,
				username TEXT NOT NULL,
				action TEXT NOT NULL,
				created_at TEXT NOT NULL DEFAULT (datetime('now'))
			)`,
		),
	]);
	actaTablesReady = true;
}

export function normalizeName(name: string): string {
	return name
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.trim()
		.toLowerCase();
}

async function resolveMatchId(body: ActaSyncPayload): Promise<
	{ matchId: number; resolvedBy: 'matchId' | 'week+teams' } | { error: string; status: number }
> {
	const normHome = normalizeName(body.homeTeam || '');
	const normAway = normalizeName(body.awayTeam || '');
	const explicitId = Number(body.matchId);
	if (Number.isInteger(explicitId) && explicitId > 0) {
		const existing = await getAdminMatch(explicitId);
		if (existing) {
			const teamsMatch =
				!normHome ||
				!normAway ||
				((normalizeName(existing.home_team) === normHome ||
					normalizeName(existing.home_short) === normHome) &&
					(normalizeName(existing.away_team) === normAway ||
						normalizeName(existing.away_short) === normAway));
			if (teamsMatch) {
				return { matchId: explicitId, resolvedBy: 'matchId' };
			}
		}
	}

	const week = Number(body.week);
	if (!normHome || !normAway || !Number.isInteger(week) || week <= 0) {
		return {
			error: 'Falta matchId válido o week/homeTeam/awayTeam para resolver el partido',
			status: 400,
		};
	}

	const db = getDb();
	const teamsRes = await db.prepare('SELECT id, name, short_name FROM teams').all();
	const teams = teamsRes.results as unknown as { id: number; name: string; short_name: string }[];
	const findTeamId = (norm: string) =>
		teams.find((t) => normalizeName(t.name) === norm || normalizeName(t.short_name) === norm)?.id ??
		null;

	const homeId = findTeamId(normHome);
	const awayId = findTeamId(normAway);
	if (!homeId || !awayId) {
		return { error: 'No se pudieron resolver los equipos indicados', status: 404 };
	}

	const matchesRes = await db
		.prepare(
			`SELECT id
			 FROM matches
			 WHERE week = ? AND home_team_id = ? AND away_team_id = ?`,
		)
		.bind(week, homeId, awayId)
		.all();
	const matches = matchesRes.results as unknown as { id: number }[];

	if (matches.length === 0) {
		return { error: 'Partido no encontrado para la jornada y equipos indicados', status: 404 };
	}
	if (matches.length > 1) {
		return {
			error: 'Resolución ambigua: hay más de un partido para esa jornada y equipos',
			status: 409,
		};
	}

	return { matchId: matches[0].id, resolvedBy: 'week+teams' };
}

async function resolvePlayerId(
	teamId: number,
	p: ActaPlayerPayload,
	existing: { id: number; name: string; number: string | null }[],
	createdPlayers: { teamId: number; id: number; name: string; number: string | null }[],
): Promise<number> {
	const numStr = String(p.number ?? '').trim();
	const normName = normalizeName(p.name || '');

	if (normName) {
		const byName = existing.find((e) => normalizeName(e.name) === normName);
		if (byName) return byName.id;
	}
	if (numStr) {
		const byNum = existing.find((e) => (e.number ?? '').trim() === numStr);
		if (byNum) return byNum.id;
	}

	const db = getDb();
	const cleanName = (p.name || `Jugador #${numStr || '?'}`).trim();
	await db
		.prepare('INSERT OR IGNORE INTO players (team_id, name, number) VALUES (?, ?, ?)')
		.bind(teamId, cleanName, numStr || null)
		.run();

	const created = (await db
		.prepare('SELECT id, name, number FROM players WHERE team_id = ? AND name = ? LIMIT 1')
		.bind(teamId, cleanName)
		.first()) as unknown as { id: number; name: string; number: string | null } | null;

	if (!created) {
		throw new Error(`No se pudo crear el jugador ${cleanName}`);
	}

	const entry = { id: created.id, name: created.name, number: created.number };
	existing.push(entry);
	createdPlayers.push({ teamId, ...entry });
	return created.id;
}

export async function applyActaSync(body: ActaSyncPayload): Promise<ActaSyncResult> {
	if (body.mode !== 'live' && body.mode !== 'final' && body.mode !== 'reset') {
		return { ok: false, error: 'mode inválido (usa live, final o reset)', status: 400 };
	}

	const resolved = await resolveMatchId(body);
	if ('error' in resolved) {
		return { ok: false, error: resolved.error, status: resolved.status };
	}

	const matchId = resolved.matchId;
	const match = await getAdminMatch(matchId);
	if (!match) {
		return { ok: false, error: 'Partido no encontrado', status: 404 };
	}

	const db = getDb();
	const homeScore = Math.max(0, Math.round(Number(body.homeScore) || 0));
	const awayScore = Math.max(0, Math.round(Number(body.awayScore) || 0));
	const hq = body.quarters?.home ?? {};
	const aq = body.quarters?.away ?? {};

	if (body.mode === 'live') {
		if (match.status !== 'scheduled') {
			return {
				ok: false,
				error: 'Solo se puede sincronizar live en partidos programados',
				status: 409,
			};
		}

		await db
			.prepare(
				`INSERT INTO live_matches (
					match_id, home_score, away_score, period, clock_ms, shot_sec,
					home_q1, home_q2, home_q3, home_q4,
					away_q1, away_q2, away_q3, away_q4,
					home_ot1, home_ot2, home_ot3,
					away_ot1, away_ot2, away_ot3,
					pbp_json, stats_json, acta_game_id, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
				ON CONFLICT(match_id) DO UPDATE SET
					home_score = excluded.home_score,
					away_score = excluded.away_score,
					period = excluded.period,
					clock_ms = excluded.clock_ms,
					shot_sec = excluded.shot_sec,
					home_q1 = excluded.home_q1, home_q2 = excluded.home_q2, home_q3 = excluded.home_q3, home_q4 = excluded.home_q4,
					away_q1 = excluded.away_q1, away_q2 = excluded.away_q2, away_q3 = excluded.away_q3, away_q4 = excluded.away_q4,
					home_ot1 = excluded.home_ot1, home_ot2 = excluded.home_ot2, home_ot3 = excluded.home_ot3,
					away_ot1 = excluded.away_ot1, away_ot2 = excluded.away_ot2, away_ot3 = excluded.away_ot3,
					pbp_json = excluded.pbp_json,
					stats_json = excluded.stats_json,
					acta_game_id = excluded.acta_game_id,
					updated_at = datetime('now')`,
			)
			.bind(
				matchId,
				homeScore,
				awayScore,
				Math.max(1, Math.round(Number(body.period) || 1)),
				Math.max(0, Math.round(Number(body.clockMs) || 0)),
				body.shotSec ?? null,
				hq.q1 ?? null,
				hq.q2 ?? null,
				hq.q3 ?? null,
				hq.q4 ?? null,
				aq.q1 ?? null,
				aq.q2 ?? null,
				aq.q3 ?? null,
				aq.q4 ?? null,
				hq.ot1 ?? null,
				hq.ot2 ?? null,
				hq.ot3 ?? null,
				aq.ot1 ?? null,
				aq.ot2 ?? null,
				aq.ot3 ?? null,
				body.pbp ? JSON.stringify(body.pbp.slice(0, 200)) : null,
				body.players ? JSON.stringify(body.players) : null,
				body.actaGameId ?? null,
			)
			.run();

		return {
			ok: true,
			mode: 'live',
			matchId,
			resolvedBy: resolved.resolvedBy,
			homeScore,
			awayScore,
		};
	}

	if (body.mode === 'final') {
		const [homeExisting, awayExisting] = await Promise.all([
			getTeamPlayers(match.home_id),
			getTeamPlayers(match.away_id),
		]);
		const createdPlayers: { teamId: number; id: number; name: string; number: string | null }[] = [];

		const statements = [
			db
				.prepare(
					`UPDATE matches SET
						status = 'finished',
						forfeit_team_id = NULL,
						home_score = ?, away_score = ?,
						home_q1 = ?, home_q2 = ?, home_q3 = ?, home_q4 = ?,
						away_q1 = ?, away_q2 = ?, away_q3 = ?, away_q4 = ?,
						home_ot1 = ?, home_ot2 = ?, home_ot3 = ?,
						away_ot1 = ?, away_ot2 = ?, away_ot3 = ?,
						observations = ?, pbp_json = ?
					 WHERE id = ?`,
				)
				.bind(
					homeScore,
					awayScore,
					hq.q1 ?? null,
					hq.q2 ?? null,
					hq.q3 ?? null,
					hq.q4 ?? null,
					aq.q1 ?? null,
					aq.q2 ?? null,
					aq.q3 ?? null,
					aq.q4 ?? null,
					hq.ot1 ?? null,
					hq.ot2 ?? null,
					hq.ot3 ?? null,
					aq.ot1 ?? null,
					aq.ot2 ?? null,
					aq.ot3 ?? null,
					body.observations?.trim() || null,
					body.pbp ? JSON.stringify(body.pbp.slice(0, 200)) : null,
					matchId,
				),
			db.prepare('DELETE FROM match_stats WHERE match_id = ?').bind(matchId),
			db.prepare('DELETE FROM live_matches WHERE match_id = ?').bind(matchId),
		];

		const insertStat = async (
			teamId: number,
			list: ActaPlayerPayload[],
			existing: { id: number; name: string; number: string | null }[],
		) => {
			for (const p of list) {
				if (p.played === false) continue;
				const playerId = await resolvePlayerId(teamId, p, existing, createdPlayers);
				const fg2 = Math.max(0, Math.round(Number(p.fg2) || 0));
				const fg3 = Math.max(0, Math.round(Number(p.fg3) || 0));
				const ftm = Math.max(0, Math.round(Number(p.ftm) || 0));
				const fta = Math.max(ftm, Math.round(Number(p.fta) || 0));
				const fouls = Math.max(0, Math.min(5, Math.round(Number(p.fouls) || 0)));
				const pts = fg2 * 2 + fg3 * 3 + ftm;

				statements.push(
					db
						.prepare(
							`INSERT OR REPLACE INTO match_stats
								(match_id, player_id, points, field_goals_made, three_pt_made,
								 free_throws_made, free_throws_attempted, fouls)
							 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
						)
						.bind(matchId, playerId, pts, fg2, fg3, ftm, fta, fouls),
				);
			}
		};

		await insertStat(match.home_id, body.players?.home ?? [], homeExisting);
		await insertStat(match.away_id, body.players?.away ?? [], awayExisting);

		await db.batch(statements);
		await recomputeStandings();

		return {
			ok: true,
			mode: 'final',
			matchId,
			resolvedBy: resolved.resolvedBy,
			homeScore,
			awayScore,
			createdPlayers,
		};
	}

	// reset
	const statements = [
		...clearResultStatements(matchId),
		db.prepare('DELETE FROM live_matches WHERE match_id = ?').bind(matchId),
		db
			.prepare(
				`UPDATE matches SET
					status = 'scheduled',
					forfeit_team_id = NULL,
					observations = NULL,
					pbp_json = NULL
				 WHERE id = ?`,
			)
			.bind(matchId),
	];
	await db.batch(statements);
	await recomputeStandings();

	return { ok: true, mode: 'reset', matchId, resolvedBy: resolved.resolvedBy };
}

interface ActaRawTeam {
	name?: string;
	color?: string;
	raw?: string;
	coach?: string;
}

interface ActaRawEvent {
	void?: boolean | number;
	type?: string;
	t?: number;
	p?: number | string;
	v?: number | string;
	per?: number;
	clk?: number;
}

export interface ActaGameState {
	id?: string;
	token?: string;
	period?: number;
	clock?: number;
	shot?: number;
	shotEnabled?: boolean;
	locked?: boolean;
	started?: boolean;
	obs?: string;
	meta?: {
		round?: string | number;
		pwaMatchId?: number | string | null;
	};
	teams?: [ActaRawTeam, ActaRawTeam] | ActaRawTeam[];
	events?: ActaRawEvent[];
}

export interface ActaGameSummary {
	pbp?: unknown[];
	shot?: number | null;
	score?: [number, number];
}

function parseRawRoster(raw: string | undefined): { n: number; name: string; start: boolean }[] {
	if (!raw) return [];
	return raw
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean)
		.map((l, i) => {
			const [n, ...rest] = l.split(';');
			let name = rest.join(';').trim();
			if (name.endsWith('*')) name = name.slice(0, -1).trim();
			return { n: Number(n), name, start: i < 5 };
		})
		.filter((p) => Number.isFinite(p.n));
}

function toMax(period: number): number {
	return period <= 2 ? 2 : period <= 4 ? 3 : 1;
}

export function deriveSyncPayloadFromActaState(
	state: ActaGameState,
	summary: ActaGameSummary | undefined,
	mode: 'live' | 'final',
): ActaSyncPayload {
	const period = Math.max(1, Math.round(Number(state.period) || 1));
	const activeEvents = (state.events ?? []).filter((e) => !e.void);

	const teams = [0, 1].map((t) => {
		const roster = parseRawRoster(state.teams?.[t]?.raw);
		const statsMap = new Map<number, ActaPlayerPayload>();
		const slots: number[] = [];

		for (const p of roster) {
			statsMap.set(p.n, {
				number: p.n,
				name: p.name,
				points: 0,
				fg2: 0,
				fg3: 0,
				ftm: 0,
				fta: 0,
				fouls: 0,
				played: true,
			});
			if (p.start && slots.length < 5) slots.push(p.n);
		}
		if (slots.length < 5) {
			for (const p of roster) {
				if (slots.length < 5 && !slots.includes(p.n)) slots.push(p.n);
			}
		}

		let score = 0;
		const per: Record<number, number> = {};
		const tf: Record<number, number> = {};
		const to: Record<number, number> = {};

		for (const e of activeEvents) {
			if (Number(e.t) !== t) continue;
			const pNum = Number(e.p);
			const ePer = Math.max(1, Number(e.per) || 1);

			if (e.type === 'PT') {
				const v = Number(e.v) || 0;
				score += v;
				per[ePer] = (per[ePer] || 0) + v;
				const pl = statsMap.get(pNum);
				if (pl) {
					pl.points += v;
					if (v === 1) {
						pl.ftm += 1;
						pl.fta += 1;
					} else if (v === 2) {
						pl.fg2 += 1;
					} else if (v === 3) {
						pl.fg3 += 1;
					}
				}
			} else if (e.type === 'MISS') {
				const v = Number(e.v) || 0;
				if (v === 1) {
					const pl = statsMap.get(pNum);
					if (pl) pl.fta += 1;
				}
			} else if (e.type === 'FOUL') {
				if (e.p !== 'coach') {
					const pl = statsMap.get(pNum);
					if (pl) pl.fouls = Math.min(5, pl.fouls + 1);
					const q = Math.min(ePer, 4);
					tf[q] = (tf[q] || 0) + 1;
				}
			} else if (e.type === 'TO') {
				to[ePer] = (to[ePer] || 0) + 1;
			} else if (e.type === 'SUB') {
				const outNum = Number(e.v);
				const inNum = Number(e.p);
				const idx = slots.indexOf(outNum);
				if (idx !== -1) {
					slots[idx] = inNum;
				} else if (!slots.includes(inNum)) {
					slots.push(inNum);
				}
			}
		}

		const toUsed =
			period <= 2
				? (to[1] || 0) + (to[2] || 0)
				: period <= 4
					? (to[3] || 0) + (to[4] || 0)
					: to[period] || 0;

		const buildQuarters = (): QuarterPayload => {
			const q: QuarterPayload = {
				q1: period >= 1 ? (per[1] ?? 0) : null,
				q2: period >= 2 || per[2] != null ? (per[2] ?? 0) : null,
				q3: period >= 3 || per[3] != null ? (per[3] ?? 0) : null,
				q4: period >= 4 || per[4] != null ? (per[4] ?? 0) : null,
				ot1: period >= 5 || per[5] != null ? (per[5] ?? 0) : null,
				ot2: period >= 6 || per[6] != null ? (per[6] ?? 0) : null,
				ot3: period >= 7 || per[7] != null ? (per[7] ?? 0) : null,
			};
			if (mode === 'final') {
				q.q1 = per[1] ?? 0;
				q.q2 = per[2] ?? 0;
				q.q3 = per[3] ?? 0;
				q.q4 = per[4] ?? 0;
			}
			return q;
		};

		return {
			score,
			quarters: buildQuarters(),
			players: [...statsMap.values()],
			teamFouls: tf[Math.min(period, 4)] || 0,
			timeoutsUsed: toUsed,
			onCourt: slots,
		};
	});

	const roundNum = Number.parseInt(String(state.meta?.round ?? ''), 10);
	const rawMatchId = Number(state.meta?.pwaMatchId);

	return {
		matchId: Number.isInteger(rawMatchId) && rawMatchId > 0 ? rawMatchId : null,
		week: Number.isInteger(roundNum) && roundNum > 0 ? roundNum : null,
		homeTeam: state.teams?.[0]?.name || '',
		awayTeam: state.teams?.[1]?.name || '',
		mode,
		actaGameId: state.id || undefined,
		homeScore: teams[0].score,
		awayScore: teams[1].score,
		period,
		clockMs: Math.max(0, Math.round(Number(state.clock) || 0)),
		shotSec:
			summary?.shot !== undefined
				? summary.shot
				: state.shotEnabled !== false
					? Math.ceil((Number(state.shot) || 24000) / 1000)
					: null,
		quarters: {
			home: teams[0].quarters,
			away: teams[1].quarters,
		},
		players: {
			home: teams[0].players,
			away: teams[1].players,
			meta: {
				teamFouls: { home: teams[0].teamFouls, away: teams[1].teamFouls },
				timeouts: {
					home: teams[0].timeoutsUsed,
					away: teams[1].timeoutsUsed,
					max: toMax(period),
				},
				onCourt: { home: teams[0].onCourt, away: teams[1].onCourt },
			},
		},
		pbp: Array.isArray(summary?.pbp) ? summary.pbp : [],
		observations: state.obs || null,
	};
}
