import { runBot } from './vendor/makefun-bot.ts';
import { createDispersedAscensionStrategy } from './strategy.ts';

await runBot(createDispersedAscensionStrategy());
