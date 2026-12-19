import test from 'node:test'
import {dashboardProcess} from './isolated-dashboard.mjs'

test('explicit direct plan waits for cold catalog before validation and never bypasses effort or login',t=>dashboardProcess(t,'cold'))
test('local direct import recovers the original cwd and engine even with stale UI directory',t=>dashboardProcess(t,'rebind'))
