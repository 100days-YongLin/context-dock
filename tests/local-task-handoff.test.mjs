import test from 'node:test'
import fs from 'node:fs'
import {dashboardProcess} from './isolated-dashboard.mjs'

test('Dashboard pins only an explicit local source, rechecks on queue drain and consumes once',t=>dashboardProcess(t,'handoff'))
test('Dashboard Orca answers check session, ordinal and question, and reject duplicate receipts',
  {skip:!fs.existsSync('/usr/bin/sqlite3')},t=>dashboardProcess(t,'answer'))
