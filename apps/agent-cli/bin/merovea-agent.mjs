#!/usr/bin/env node

import { createAgentCli } from '../src/cli.mjs';

process.exitCode = await createAgentCli().main();
