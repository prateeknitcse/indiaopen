import type { MatchConfig, Team } from './types.js';

// Fictional squads. Using made-up players means the language model has no outside
// knowledge to draw on, so anything it says about them has to come from our data.
export const MUMBAI: Team = {
  code: 'MUM',
  name: 'Mumbai Monsoons',
  color: '#1d6fd8',
  players: [
    { name: 'Aarav Mehta', role: 'bat', bat: 0.82 },
    { name: 'Rohan Kulkarni', role: 'bat', bat: 0.78 },
    { name: 'Ishaan Desai', role: 'bat', bat: 0.8 },
    { name: 'Kabir Shetty', role: 'all', bat: 0.72, bowl: { skill: 0.62, type: 'pace' } },
    { name: 'Vihaan Rao', role: 'wk', bat: 0.74 },
    { name: 'Arjun Nair', role: 'all', bat: 0.66, bowl: { skill: 0.7, type: 'spin' } },
    { name: 'Neel Pawar', role: 'all', bat: 0.58, bowl: { skill: 0.66, type: 'pace' } },
    { name: 'Dev Malhotra', role: 'bowl', bat: 0.4, bowl: { skill: 0.78, type: 'spin' } },
    { name: 'Tanmay Joshi', role: 'bowl', bat: 0.3, bowl: { skill: 0.8, type: 'pace' } },
    { name: 'Om Bhosale', role: 'bowl', bat: 0.25, bowl: { skill: 0.76, type: 'pace' } },
    { name: 'Pranav Iyer', role: 'bowl', bat: 0.22, bowl: { skill: 0.74, type: 'spin' } },
  ],
};

export const BENGALURU: Team = {
  code: 'BLR',
  name: 'Bengaluru Blazers',
  color: '#d62f3a',
  players: [
    { name: 'Aditya Hegde', role: 'bat', bat: 0.8 },
    { name: 'Karthik Gowda', role: 'bat', bat: 0.79 },
    { name: 'Rahul Menon', role: 'bat', bat: 0.81 },
    { name: 'Samarth Reddy', role: 'all', bat: 0.7, bowl: { skill: 0.64, type: 'spin' } },
    { name: 'Nikhil Bhat', role: 'wk', bat: 0.73 },
    { name: 'Varun Shenoy', role: 'all', bat: 0.67, bowl: { skill: 0.68, type: 'pace' } },
    { name: 'Ritvik Kamath', role: 'all', bat: 0.6, bowl: { skill: 0.67, type: 'spin' } },
    { name: 'Manish Pai', role: 'bowl', bat: 0.38, bowl: { skill: 0.79, type: 'pace' } },
    { name: 'Akash Naidu', role: 'bowl', bat: 0.3, bowl: { skill: 0.77, type: 'spin' } },
    { name: 'Harsh Patil', role: 'bowl', bat: 0.26, bowl: { skill: 0.8, type: 'pace' } },
    { name: 'Yuvan Krishnan', role: 'bowl', bat: 0.2, bowl: { skill: 0.73, type: 'pace' } },
  ],
};

export const DEMO_MATCH_ID = 'demo';

export function demoMatchConfig(oversPerInnings: number): MatchConfig {
  return {
    id: DEMO_MATCH_ID,
    title: 'Mumbai Monsoons vs Bengaluru Blazers',
    venue: 'Marine Drive Oval, Mumbai',
    format: oversPerInnings === 20 ? 'T20' : `${oversPerInnings}-over`,
    oversPerInnings,
    teams: [MUMBAI, BENGALURU],
    simulated: true,
  };
}

export function teamByCode(config: MatchConfig, code: string): Team {
  const team = config.teams.find((t) => t.code === code);
  if (!team) throw new Error(`Unknown team ${code}`);
  return team;
}

export function otherTeam(config: MatchConfig, code: string): Team {
  const team = config.teams.find((t) => t.code !== code);
  if (!team) throw new Error(`No opponent for ${code}`);
  return team;
}

export function allPlayerNames(config: MatchConfig): string[] {
  return config.teams.flatMap((t) => t.players.map((p) => p.name));
}
