#!/usr/bin/env node
import { poolCommand } from "./commands.ts"
import { serve } from "./serve.ts"

if (process.argv[2]) process.exitCode = await poolCommand(process.argv.slice(2), process.env)
else await serve()
