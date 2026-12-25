import { teamLookup } from '../format';
import type { Snapshot } from '../types';
import { Empty } from './States';

export function Scorecard({ snapshot }: { snapshot: Snapshot }) {
  const team = teamLookup(snapshot);
  const innings = snapshot.innings.filter((i) => i.legalBalls > 0 || i.batters.some((b) => b.balls > 0) || i.complete);
  if (innings.length === 0) return <Empty title="Scorecard appears after the first ball" icon="📋" />;

  return (
    <div className="scorecard">
      {innings.map((inn) => (
        <section key={inn.number} className="card" aria-labelledby={`inn-${inn.number}`}>
          <h3 className="card-title" id={`inn-${inn.number}`}>
            {team.name(inn.battingTeam)} · {inn.runs}/{inn.wickets} ({inn.overs} ov)
            {inn.target !== null && <span className="muted"> · target {inn.target}</span>}
          </h3>
          <div className="table-scroll">
            <table>
              <caption className="visually-hidden">Batting, {team.name(inn.battingTeam)}</caption>
              <thead>
                <tr>
                  <th scope="col">Batter</th>
                  <th scope="col" className="num">R</th>
                  <th scope="col" className="num">B</th>
                  <th scope="col" className="num">4s</th>
                  <th scope="col" className="num">6s</th>
                  <th scope="col" className="num">SR</th>
                </tr>
              </thead>
              <tbody>
                {inn.batters.map((b) => (
                  <tr key={b.name}>
                    <th scope="row">
                      {b.name}
                      {(b.name === inn.striker || b.name === inn.nonStriker) && !inn.complete ? '*' : ''}
                      <span className="dismissal">{b.out ? b.howOut : 'not out'}</span>
                    </th>
                    <td className="num">
                      <strong>{b.runs}</strong>
                    </td>
                    <td className="num">{b.balls}</td>
                    <td className="num">{b.fours}</td>
                    <td className="num">{b.sixes}</td>
                    <td className="num">{b.strikeRate.toFixed(1)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="small">
            Extras {inn.extras.total} (wd {inn.extras.wides}, nb {inn.extras.noballs}, b {inn.extras.byes}, lb {inn.extras.legbyes}) · Run rate {inn.runRate.toFixed(2)}
          </p>
          {inn.fallOfWickets.length > 0 && (
            <p className="small">
              <strong>Fall of wickets:</strong> {inn.fallOfWickets.map((f) => `${f.runs}-${f.wicket} (${f.player}, ${f.overs})`).join(', ')}
            </p>
          )}
          <div className="table-scroll">
            <table>
              <caption className="visually-hidden">Bowling, {team.name(inn.bowlingTeam)}</caption>
              <thead>
                <tr>
                  <th scope="col">Bowler</th>
                  <th scope="col" className="num">O</th>
                  <th scope="col" className="num">M</th>
                  <th scope="col" className="num">R</th>
                  <th scope="col" className="num">W</th>
                  <th scope="col" className="num">Econ</th>
                </tr>
              </thead>
              <tbody>
                {inn.bowlers.map((b) => (
                  <tr key={b.name}>
                    <th scope="row">{b.name}</th>
                    <td className="num">{b.overs}</td>
                    <td className="num">{b.maidens}</td>
                    <td className="num">{b.runs}</td>
                    <td className="num">
                      <strong>{b.wickets}</strong>
                    </td>
                    <td className="num">{b.economy.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}
