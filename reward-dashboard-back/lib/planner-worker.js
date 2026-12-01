'use strict';
const {parentPort,workerData}=require('node:worker_threads');
const {analyze}=require('./planner');
try { parentPort.postMessage({report:analyze(workerData.clusters,workerData.config,Date.now(),workerData.options)}); }
catch(error){parentPort.postMessage({error:error.message});}
