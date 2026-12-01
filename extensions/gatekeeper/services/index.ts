// The services the gatekeeper serves, in the order its tools are listed. Each one is a declaration and its API calls
// (lib/types.ts Service); the core does every check.
import type { Service } from '../lib/types.ts';
import slack from './slack/index.ts';
import github from './github/index.ts';
import linear from './linear/index.ts';
import sentry from './sentry/index.ts';

export const SERVICES: Service[] = [slack, github, linear, sentry];
export const serviceOf = (name: string): Service | undefined => SERVICES.find((s) => s.name === name);
