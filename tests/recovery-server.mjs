import { start } from '../services/server.mjs';

if (!process.send || !process.argv[2]) throw Error('Run this fixture via npm run evidence');
process.on('disconnect', () => process.exit(0));
await start({ database: process.argv[2] });
process.send('listening');
