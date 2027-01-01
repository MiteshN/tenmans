import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { Award, LadderRow, PlayerCard } from '../../../shared/types.ts';
import { Awards } from '../Awards.tsx';
import { fixed, percent, signed, useApi, useTitle } from '../lib.ts';
import { useBoot, useStore } from '../store.ts';
import { AgentArt, Avatar, BigName, Form, RankIcon, Segmented } from '../ui.tsx';
import { Predictors } from './Predictors.tsx';

/** Averages mean nothing after one lucky game, so those boards need a few. */
const MIN_GAMES = 3;

type Category = {
  id: string;
  label: string;
  value: (row: LadderRow) => number | null;
  show: (row: LadderRow) => string;
  average?: boolean;
  /** Written above the leader's name. */
  best: string;
};

const ELO: Category = { id: 'elo', label: 'Elo', value: (r) => r.elo, show: (r) => String(r.elo), best: 'Highest Elo' };
const GAINED: Category = { id: 'elo', label: 'Elo gained', value: (r) => r.gained, show: (r) => signed(r.gained), best: 'Leading the act' };
const REST: Category[] = [
  { id: 'wins', label: 'Wins', value: (r) => r.wins, show: (r) => String(r.wins), best: 'Most wins' },
  { id: 'rate', label: 'Win rate', value: (r) => r.wins / r.games, show: (r) => percent(r.wins, r.games), average: true, best: 'Best win rate' },
  { id: 'acs', label: 'ACS', value: (r) => r.acs, show: (r) => fixed(r.acs), average: true, best: 'Best combat score' },
  { id: 'kd', label: 'K/D', value: (r) => r.kd, show: (r) => fixed(r.kd, 2), average: true, best: 'Best K/D' },
  { id: 'adr', label: 'Damage', value: (r) => r.adr, show: (r) => fixed(r.adr), average: true, best: 'Most damage per round' },
  { id: 'mvps', label: 'MVPs', value: (r) => r.mvps, show: (r) => String(r.mvps), best: 'Most MVPs' },
  { id: 'hs', label: 'Headshots', value: (r) => r.hs, show: (r) => (r.hs === null ? '–' : `${Math.round(r.hs * 100)}%`), average: true, best: 'Best headshot rate' },
];

const BOARDS = [
  { value: 'players', label: 'Players' },
  { value: 'predictions', label: 'Predictions' },
] as const;

export function Ladder() {
  const [params, setParams] = useSearchParams();
  const board = params.get('board') === 'predictions' ? 'predictions' : 'players';
  useTitle(board === 'predictions' ? 'Predictions' : 'Ladder');
  const tabs = <Segmented label="Which ladder" options={[...BOARDS]} value={board} onChange={(value) => setParams(value === 'players' ? {} : { board: value })} />;
  return board === 'predictions' ? <Predictors tabs={tabs} /> : <PlayerLadder tabs={tabs} />;
}

function PlayerLadder({ tabs }: { tabs: React.ReactNode }) {
  const { acts, me } = useBoot();
  const players = useStore((s) => s.players);
  const change = useStore((s) => s.match?.seq);
  const [params, setParams] = useSearchParams();
  const [sort, setSort] = useState('elo');

  // The current act unless the address says otherwise, so links to a board can be shared.
  const period = params.get('act') ?? acts[0]?.id ?? 'all';
  const act = acts.find((a) => a.id === period);
  const { data } = useApi<LadderRow[]>(act ? `/ladder?act=${act.id}` : '/ladder', change);
  const awards = useApi<Award[]>(act ? `/acts/${act.id}/awards` : null, change).data;
  const categories = [act ? GAINED : ELO, ...REST];
  const category = categories.find((c) => c.id === sort) ?? categories[0]!;

  const enough = (row: LadderRow) => !category.average || row.games >= MIN_GAMES;
  const rows = (data ?? [])
    .filter((row) => players.has(row.playerId))
    .sort((a, b) => Number(enough(b)) - Number(enough(a)) || (category.value(b) ?? -1) - (category.value(a) ?? -1) || b.games - a.games);
  const leader = rows[0] && enough(rows[0]) ? rows[0] : undefined;
  const leaderCard = leader && players.get(leader.playerId);

  return (
    <div className="page ladder">
      <header className="ladder-top">
        <div className="ladder-title">
          <h1>Ladder</h1>
          {tabs}
          <div className="period">
            {acts[0] && <button type="button" aria-pressed={period === acts[0].id} onClick={() => setParams({ act: acts[0]!.id })}>This act</button>}
            <button type="button" aria-pressed={!act} onClick={() => setParams({ act: 'all' })}>All time</button>
            {acts.length > 1 && (
              <select aria-label="Past acts" value={act && act !== acts[0] ? act.id : ''} onChange={(e) => setParams({ act: e.target.value })}>
                <option value="" disabled>Past acts</option>
                {acts.slice(1).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            )}
          </div>
          <p className="muted">
            {act ? `${act.name}. Ranked by Elo gained during the act, so everyone starts level.` : 'Every game ever played here, ranked by current Elo.'}
          </p>
        </div>
        {leader && leaderCard && (
          <Link className="leader" to={`/players/${leaderCard.id}`}>
            <AgentArt agent={leaderCard.agent} />
            <span className="leader-text">
              <small>{category.best}</small>
              <BigName as="strong" name={leaderCard.name} />
              <span className="num">{category.show(leader)}</span>
            </span>
          </Link>
        )}
      </header>

      {data && rows.length === 0 ? (
        <p className="empty">No games in this period.</p>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col"><span className="sr">Place</span></th>
                <th scope="col" className="left">Player</th>
                {categories.map((c) => (
                  <th key={c.id} scope="col" aria-sort={c.id === category.id ? 'descending' : undefined}>
                    <button type="button" onClick={() => setSort(c.id)}>{c.label}</button>
                  </th>
                ))}
                <th scope="col">Played</th>
                <th scope="col">Last 5</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <Row key={row.playerId} row={row} place={enough(row) ? i + 1 : null} player={players.get(row.playerId)!} categories={categories} active={category.id} me={row.playerId === me.id} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {category.average && <p className="muted footnote">You need {MIN_GAMES} games in the period to be ranked here.</p>}
      {awards && awards.length > 0 && (
        <section className="ladder-awards">
          <header className="section-head"><h2>{act === acts[0] ? 'The act so far' : 'How the act went'}</h2></header>
          <Awards awards={awards} />
        </section>
      )}
    </div>
  );
}

function Row({ row, place, player, categories, active, me }: { row: LadderRow; place: number | null; player: PlayerCard; categories: Category[]; active: string; me: boolean }) {
  return (
    <tr className={me ? 'is-me' : ''}>
      <td className="place num">{place ?? '–'}</td>
      <th scope="row" className="left">
        <Link className="who" to={`/players/${player.id}`}>
          <Avatar player={player} size={34} />
          <span>
            <strong>{player.name}</strong>
            {player.position && <span className="position">{player.position}</span>}
          </span>
          <RankIcon player={player} size={24} />
        </Link>
      </th>
      {categories.map((c) => <td key={c.id} className={`num ${c.id === active ? 'active' : ''}`}>{c.show(row)}</td>)}
      <td className="num">{row.games}</td>
      <td><Form results={player.form} /></td>
    </tr>
  );
}
