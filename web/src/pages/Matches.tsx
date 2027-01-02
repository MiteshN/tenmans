import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { plays } from '../../../server/core/lobby.ts';
import type { Bet, Lobby, MatchDetail, MatchLine, MatchSummary, TeamIndex } from '../../../shared/types.ts';
import { DuelGrid } from '../Duels.tsx';
import { api, attempt, fixed, formatTime, nightOf, useApi, useTitle, winnerOf } from '../lib.ts';
import { ScoreForm } from '../room/Live.tsx';
import { seriesLine, SeriesTiles } from '../Series.tsx';
import { SwapDialog } from '../SwapDialog.tsx';
import { useMe, useStore } from '../store.ts';
import { AgentArt, AgentIcon, Avatar, BigName, Button, ConfirmButton, Delta, MapArt, Notice, PlayerLink } from '../ui.tsx';

/** One game as a strip: both teams, the score and the map. `viewer` shows it from one player's side. */
function MatchRow({ match, viewer }: { match: MatchSummary; viewer?: string }) {
  const winner = winnerOf(match);
  const line = match.lines.find((l) => l.playerId === viewer);
  return (
    <Link className={`match-row ${match.status === 'void' ? 'is-void' : ''}`} to={`/matches/${match.id}`}>
      <span className={`match-side side-0 ${winner === 0 ? 't0' : ''}`}>
        <span className="match-name">{match.teamNames[0]}</span>
        <span className="match-score num">{match.score?.[0]}</span>
      </span>
      <span className="match-map">
        <MapArt map={match.map} kind="list" />
        <span>{match.map ?? 'Unknown map'}</span>
      </span>
      <span className={`match-side side-1 ${winner === 1 ? 't1' : ''}`}>
        <span className="match-score num">{match.score?.[1]}</span>
        <span className="match-name">{match.teamNames[1]}</span>
      </span>
      {line && <Delta value={line.eloDelta} />}
      {match.status === 'void' && <span className="tag">Voided</span>}
    </Link>
  );
}

/** Matches newest first, with the maps of a series kept together in playing order. */
export function MatchList({ matches, viewer, atLeast = Infinity }: { matches: MatchSummary[]; viewer?: string; atLeast?: number }) {
  const groups: MatchSummary[][] = [];
  for (const match of matches) {
    const last = groups.at(-1);
    if (match.series && last?.[0]!.series?.id === match.series.id) last.push(match);
    else if (groups.flat().length >= atLeast) break;
    else groups.push([match]);
  }
  const row = (match: MatchSummary) => <MatchRow key={match.id} match={match} viewer={viewer} />;
  return (
    <div className="match-list">
      {groups.map((group) => {
        const { id, series, teamNames } = group[0]!;
        if (!series) return row(group[0]!);
        return (
          <section key={id} className="match-series">
            <header><h3>{seriesLine(teamNames, series.wins, series.bestOf)}</h3><p className="muted">Best of {series.bestOf}</p></header>
            {group.toReversed().map(row)}
          </section>
        );
      })}
    </div>
  );
}

export function Matches() {
  useTitle('Matches');
  const change = useStore((s) => s.match?.seq);
  const { data: latest, error } = useApi<MatchSummary[]>('/matches', change);
  const [older, setOlder] = useState<MatchSummary[]>([]);
  const [done, setDone] = useState(false);
  useEffect(() => {
    setOlder([]);
    setDone(false);
  }, [change]);
  if (error) return <Notice title="Can't load matches">{error}</Notice>;
  if (!latest) return <div className="page" />;

  const all = [...latest, ...older];
  const more = async () => {
    const next = await attempt(api<MatchSummary[]>(`/matches?before=${all.at(-1)!.endedAt}`));
    if (!next) return;
    setOlder([...older, ...next]);
    setDone(next.length < 20);
  };
  const nights = Map.groupBy(all, (match) => nightOf(match.endedAt!));

  return (
    <div className="page">
      <h1 className="page-title">Matches</h1>
      {all.length === 0 && <p className="empty">No games yet. Open a lobby and the results land here.</p>}
      {[...nights].map(([night, matches]) => (
        <section key={night} className="night">
          <header className="section-head">
            <h2>{night}</h2>
            {matches.filter((match) => match.status === 'done').length > 1 && <Link to={`/nights/${matches.find((match) => match.status === 'done')!.id}`}>Recap</Link>}
          </header>
          <MatchList matches={matches} />
        </section>
      ))}
      {all.length >= 20 && !done && <div className="actions actions-center"><Button onClick={more}>Show older games</Button></div>}
    </div>
  );
}

/** Who predicted the game right, and what it did to their points. */
function Calls({ matchId, winner, change }: { matchId: number; winner: TeamIndex; change: unknown }) {
  const players = useStore((s) => s.players);
  const { data: bets } = useApi<Bet[]>(`/matches/${matchId}/bets`, change, winner);
  if (!bets || bets.length === 0) return null;
  const sides = [
    { title: 'Called it', bets: bets.filter((bet) => bet.team === winner), points: (bet: Bet) => bet.pays - bet.stake },
    { title: 'Got it wrong', bets: bets.filter((bet) => bet.team !== winner), points: (bet: Bet) => -bet.stake },
  ];
  return (
    <section className="calls" aria-label="Predictions">
      {sides.filter((side) => side.bets.length > 0).map((side) => (
        <div key={side.title}>
          <h3>{side.title}</h3>
          <ul>
            {side.bets.map((bet) => {
              const player = players.get(bet.playerId);
              return player && <li key={player.id}><Link className="who" to={`/players/${player.id}`}><Avatar player={player} size={28} /><strong>{player.name}</strong></Link> <Delta value={side.points(bet)} /></li>;
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}

export function MatchPage() {
  const { id } = useParams();
  const me = useMe();
  const navigate = useNavigate();
  const change = useStore((s) => s.match?.seq);
  const busy = useStore((s) => s.lobbies.some((lobby) => lobby.members.includes(me.id)));
  const { data: match, error } = useApi<MatchDetail>(`/matches/${id}`, change);
  const [fixing, setFixing] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const players = useStore((s) => s.players);
  useTitle(match?.score ? `${match.teamNames[0]} ${match.score[0]}-${match.score[1]} ${match.teamNames[1]}` : 'Match');
  if (error) return <Notice title="No such match" action={<Link className="btn btn-primary" to="/matches">All matches</Link>}>{error}</Notice>;
  if (!match) return <div className="page" />;

  const winner = winnerOf(match);
  const played = match.lines.some((line) => line.playerId === me.id);
  const again = async () => {
    const lobby = await attempt(api<Lobby>(`/matches/${match.id}/again`, { method: 'POST' }));
    if (lobby) navigate(`/lobby/${lobby.id}`);
  };
  const correct = async (score: [number, number]) => {
    if (await attempt(api(`/admin/matches/${match.id}/score`, { body: { score } }))) setFixing(false);
  };

  const strangers = match.lines.filter((line) => line.playedAs);
  const fixPlayer = (out: string, incoming: string) =>
    attempt(api(`/admin/matches/${match.id}/player`, { body: { out, in: incoming } })).then((result) => result !== null);
  const others = [...players.values()].filter((p) => !match.lines.some((line) => line.playerId === p.id)).sort((a, b) => Number(plays(b)) - Number(plays(a)) || a.name.localeCompare(b.name));

  return (
    <div className="match-page">
      <section className="result">
        {([0, 1] as TeamIndex[]).map((team) => {
          const best = match.lines.find((line) => line.team === team && line.agent);
          return (
            <div key={team} className={`result-side t${team} ${winner !== null && winner !== team ? 'result-lost' : ''}`}>
              <AgentArt agent={best?.agent} className={team === 0 ? 'art-left' : 'art-right'} />
              <BigName as="h2" name={match.teamNames[team]} />
              <p className="num">{match.score?.[team] ?? '–'}</p>
            </div>
          );
        })}
        <div className="result-map">
          <MapArt map={match.map} kind="list" />
          <strong>{match.map ?? 'Unknown map'}</strong>
          <span>{match.endedAt ? `${nightOf(match.endedAt)}, ${formatTime(match.endedAt)}` : 'Live now'}</span>
        </div>
      </section>

      <div className="page">
        {match.series && (
          <section className="match-in-series" aria-label="Series">
            <h2>{seriesLine(match.teamNames, match.series.wins, match.series.bestOf)}</h2>
            <SeriesTiles names={match.teamNames} tiles={match.series.maps.map((m) => ({ key: m.matchId, map: m.map, score: m.score, note: 'Live', to: `/matches/${m.matchId}`, current: m.matchId === match.id }))} />
          </section>
        )}
        {match.status === 'void' && <p className="banner">This match is voided. It doesn't count for Elo or stats.</p>}
        {match.status === 'done' && !match.hasScoreboard && <p className="banner">No scoreboard yet, so Elo went by the result alone. If it turns up in someone's match history, it gets added and Elo is worked out again.</p>}
        {strangers.map((line) => (
          <p key={line.playerId} className="banner"><strong>{line.name}</strong>'s linked account wasn't in this game, but <strong>{line.playedAs}</strong> was. If that was someone else, {me.admin ? 'use "Fix who played" below' : 'ask an admin to fix it'}.</p>
        ))}
        {([0, 1] as TeamIndex[]).map((team) => <Scoreboard key={team} match={match} team={team} />)}
        {match.status === 'done' && match.lines.every((line) => line.acs !== null) && (
          <p className="muted">Elo counts the result first, then how you played for your Elo and the role you were on. So the top fragger doesn't always gain the most.</p>
        )}
        <DuelGrid match={match} />
        {winner !== null && match.status === 'done' && <Calls matchId={match.id} winner={winner} change={change} />}
        <div className="actions">
          {match.status === 'done' && played && !busy && <Button tone="primary" className="btn-big" onClick={again}>Play again with these ten</Button>}
          {me.admin && match.status === 'done' && <Button onClick={() => setFixing(!fixing)} aria-expanded={fixing}>Correct the score</Button>}
          {me.admin && match.status === 'done' && <Button onClick={() => setSwapping(true)}>Fix who played</Button>}
          {me.admin && match.status === 'done' && <ConfirmButton confirm="Sure? Void it" onConfirm={() => attempt(api(`/admin/matches/${match.id}/void`, { body: { void: true } }))}>Void match</ConfirmButton>}
          {me.admin && match.status === 'void' && <Button onClick={() => attempt(api(`/admin/matches/${match.id}/void`, { body: { void: false } }))}>Count it again</Button>}
        </div>
        {fixing && match.score && <ScoreForm names={match.teamNames} initial={match.score} onSubmit={correct} submit="Save score" />}
        {swapping && (
          <SwapDialog
            title="Fix who played"
            labels={["Who wasn't there?", 'Who played instead?']}
            leaving={match.lines.map((line) => ({ player: { id: line.playerId, name: line.name, avatar: line.avatar, agent: line.agent }, team: line.team, note: line.playedAs ? `as ${line.playedAs}` : `Team ${match.teamNames[line.team]}` }))}
            coming={others.map((player) => ({ player, team: null, note: '' }))}
            empty="There's nobody else here yet."
            onSwap={fixPlayer}
            onClose={() => setSwapping(false)}
          />
        )}
      </div>
    </div>
  );
}

function Scoreboard({ match, team }: { match: MatchSummary; team: TeamIndex }) {
  const lines = match.lines.filter((line) => line.team === team);
  const counted = match.lines.some((line) => line.clutches !== null);
  const stat = (line: MatchLine, key: 'acs' | 'kills' | 'deaths' | 'assists' | 'adr' | 'firstKills') => <td className="num">{fixed(line[key])}</td>;
  return (
    <div className="table-scroll">
      <table className="table scoreboard">
        <caption className={`t${team}`}>{match.teamNames[team]}</caption>
        <thead>
          <tr>
            <th scope="col" className="left">Player</th>
            <th scope="col">Elo</th>
            <th scope="col"><abbr title="Average combat score">ACS</abbr></th>
            <th scope="col"><abbr title="Kills">K</abbr></th>
            <th scope="col"><abbr title="Deaths">D</abbr></th>
            <th scope="col"><abbr title="Assists">A</abbr></th>
            <th scope="col"><abbr title="Damage per round">ADR</abbr></th>
            <th scope="col"><abbr title="Headshot percentage">HS</abbr></th>
            <th scope="col"><abbr title="First kills">FK</abbr></th>
            {counted && <th scope="col"><abbr title="Rounds won as the last one standing, and how many were left">Clutch</abbr></th>}
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => (
            <tr key={line.playerId}>
              <th scope="row" className="left">
                <PlayerLink id={line.playerId}>
                  {line.agent ? <AgentIcon agent={line.agent} /> : <Avatar player={line} size={34} />}
                  <span className="name-tags">
                    <strong>{line.name}</strong>
                    {line.playerId === match.mvp && <span className="tag tag-mvp">MVP</span>}
                    {line.aces !== null && line.aces > 0 && <span className="tag">{line.aces === 1 ? 'Ace' : `${line.aces} aces`}</span>}
                    {line.captain && <span className="tag tag-quiet">Captain</span>}
                  </span>
                </PlayerLink>
              </th>
              <td className="num">{match.status === 'done' ? <><Delta value={line.eloDelta} /> <span className="muted">{line.eloBefore + line.eloDelta}</span></> : '–'}</td>
              {stat(line, 'acs')}
              {stat(line, 'kills')}
              {stat(line, 'deaths')}
              {stat(line, 'assists')}
              {stat(line, 'adr')}
              <td className="num">{line.hs === null ? '–' : `${Math.round(line.hs * 100)}%`}</td>
              {stat(line, 'firstKills')}
              {counted && <td className="num">{line.clutches?.length ? <>1v{line.clutches[0]}{line.clutches.length > 1 && <span className="muted"> +{line.clutches.length - 1}</span>}</> : '–'}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
