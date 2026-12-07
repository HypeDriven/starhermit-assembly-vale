// The rules engine (js/rules.js, pure and deterministic) and the shipped
// content (js/content.js), loaded as classic scripts so the node tests run
// the same files, with the types of the parts the client uses.
import { loadClassic } from "starhermit:script";

loadClassic("js/rng.js");
loadClassic("js/works.js");
loadClassic("js/rules.js");
loadClassic("js/content.js");

export type Layer = 0 | 1;
export type BuildKind = "belt" | "machine" | "pipe" | "power" | "haul" | "lift" | "robot";
export type Network = "pipe" | "power";
export type Piece = { x: number; y: number; kind: BuildKind; dir: Dir; recipe?: string; level?: number };
export type Dir = "N" | "E" | "S" | "W";
export interface Item { id: number; t: string }
export interface Cell {
  k: "rock" | "water" | "sink" | "source" | "belt" | "machine" | "haul" | "lift" | "robot";
  dir?: Dir; item?: string; itemRef?: Item | null; recipe?: string; level?: number;
  inBuf?: Item | null; outBuf?: Item | null; extraBuf?: Item | null; sideBuf?: Item | null; prog?: number; eta?: number | null; landed?: boolean;
}
export interface Recipe { id: string; name: string; input: string; output: string; extraInput?: string; sideOutput?: string; paint?: Record<string,string>; liquid?: boolean }
export interface Cfg {
  id?: string; kind: string; name?: string; theme?: string; seed?: number;
  board: { cols: number; rows: number };
  terrain?: { x: number; y: number; k: "rock" | "water" }[];
  sources?: { x: number; y: number }[];
  sink: { x: number; y: number };
  contracts: Record<string, number>;
  tickLimit?: number; buildLimit?: number; gold: number; upgrades?: boolean;
  allowedRecipes?: string[];
  mechanics?: { undo?: boolean };
  lesson?: { id: string };
  challengeId?: string; practiceDifficulty?: string;
  par?: { ticks?: number };
  works?: { deck?: boolean; power?: boolean; tools: BuildKind[]; stamps?: boolean; research?: Record<string, number>;
    supplies?: Partial<Record<Network, { x: number; y: number }>>;
    expedition?: { x: number; y: number; cost: number; research: number; travel: number; good: string } };

}
export interface State {
  cfg: Cfg; tick: number; gold: number; builds: number;
  grid: (Cell | null)[][];
  upper?: (Cell | null)[][];
  utility?: Record<Network,Record<string,boolean>>;
  research?: number;
  expedition?: { status: "ready" | "travel" | "returned"; remaining: number };
  progress: Record<string, number>;
  sold: Record<string, number>;
  contractDone: Record<string, boolean>;
  score: { goods: number; contractBonus: number; goldLeft: number; speedBonus: number; total: number };
  terminal: { won: boolean; reason?: string } | null;
}
export interface RulesEvent { type: string; x?: number; y?: number; kind?: string; dir?: Dir; layer?: Layer; level?: number; item?: string; value?: number }
export interface Result { ok: boolean; reason?: string; state: State; events: RulesEvent[] }
interface Command { type: string; [k: string]: unknown }
interface RulesApi {
  DIRS: Record<Dir, [number, number]>;
  createGame(cfg: Cfg): State;
  applyCommand(state: State, cmd: Command): Result;
  hint(state: State): { cmd: Command & { x: number; y: number; kind?: string; recipe?: string }; why?: string } | null;
  buildCatalog(state: State): { kind: string; recipe?: string; cost: number; afford: boolean; research?: number }[];
  beltCost(state: State): number;
  recipeById(cfg: Cfg, id: string | undefined): Recipe | null;
  processTime(rec: Recipe, level: number): number;
  cellAt(state: State, x: number, y: number, layer?: Layer): Cell | null | undefined;
  copyStamp(state: State, x1: number, y1: number, x2: number, y2: number, layer: Layer): Piece[] | null;
  cleanStamp(pieces: unknown): Piece[] | null;
  stampQuote(state: State, pieces: Piece[]): {gold: number; ticks: number} | null;
  networkState(state: State, kind: Network): Set<string>;
  machineStatus(state: State, x: number, y: number, layer?: Layer, nets?: Record<Network,Set<string>>): {reason:string;progress:number;time:number} | null;
  inBounds(cfg: Cfg, x: number, y: number): boolean;
}
interface ContentApi {
  GOOD_META: Record<string, { color: string; name: string }>;
  THEMES: Record<string, { tileA: string; tileB: string; rock: string; water: string; belt: string; accent: string }>;
  JOURNEY: { id: string; mastery?: boolean }[];
  LESSONS: { id: string }[];
  CHALLENGES: { id: string }[];
  WORK_ORDERS: { id: string }[];
  workCfg(i: number): Cfg;
  PRACTICE: Record<string, unknown>;
  journeyCfg(i: number): Cfg;
  lessonCfg(i: number): Cfg;
  challengeCfg(id: string): Cfg;
  practiceCfg(diff: string, seed: null): Cfg;
  scoreChaseCfg(seed: null): Cfg;
  dailyConfig(day: string): Cfg;
}
const G = globalThis as unknown as { AVRules: RulesApi; AVContent: ContentApi };
export const Rules = G.AVRules;
export const Content = G.AVContent;

