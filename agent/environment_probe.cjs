// Embedded by the supervisor. Run in the selected job shell, before any
// product script. Neither the gateway response nor a system error is logged.
const http = require('node:http');
const {isDeepStrictEqual} = require('node:util');

async function probeEnvironment(order, request) {
  const inputs = order?.operator_inputs;
  if (!Array.isArray(inputs) || !inputs.length || inputs.length%4 || new Set(inputs.map(i=>i.input_id)).size!==inputs.length ||
      inputs.some((i,index) => i.field!==['host','port','database','user'][index%4] ||
      !i.requirement_id || i.input_id!==i.requirement_id+'/'+i.field ||
      i.requirement_id!==inputs[index-index%4].requirement_id ||
      !Number.isSafeInteger(i.version) || i.version<1 ||
      (i.field==='port' ? !Number.isInteger(i.value) : typeof i.value!=='string' || !i.value.trim()))) return 41;
  if (order.context!=='development' || !['CODE','VALIDATE'].includes(order.role)) return 42;
  if (!order.paths?.length || !order.permissions?.length || !order.job_id || !order.execution_id ||
      !order.project || !order.environment || !order.service) return 43;
  let observed;
  try { observed = await request(order.paths[0]); } catch { return 44; }
  if (typeof observed?.healthy!=='boolean' || !['project','environment','service','job_id','execution_id','role'].every(
    k=>order[k] && observed[k]===order[k]) || !isDeepStrictEqual(observed.connections,order.operator_inputs.filter(i=>i.field==='host').map(({requirement_id})=>
      Object.fromEntries(order.operator_inputs.filter(i=>i.requirement_id===requirement_id).map(i=>[i.field,i.value]))))) return 45;
  return observed.healthy ? 0 : 46;
}

function identity(path) {
  return new Promise((resolve,reject)=>{
    const socketPath = process.env.ROADMAP_TEST_SOCKET;
    if (!socketPath?.startsWith('/')) { reject(); return; }
    const request = http.get({socketPath,path,agent:false,
      signal:AbortSignal.timeout(5000)},response=>{
      if (response.statusCode!==200) { response.destroy(); reject(); return; }
      let data = '';
      response.setEncoding('utf8');
      response.on('error',reject);
      response.on('data',chunk=>{
        data+=chunk;
        if (data.length>65536) { response.destroy(); reject(); }
      });
      response.on('end',()=>{ try { resolve(JSON.parse(data)); } catch { reject(); } });
    });
    request.on('error',reject);
  });
}

if (require.main===module || !require.main && process.argv[1]==='-') {
  Promise.resolve().then(()=>probeEnvironment(JSON.parse(process.env.ROADMAP_TEST_ENVIRONMENT),identity))
    .then(status=>{ process.exitCode=status; },()=>{ process.exitCode=41; });
}
module.exports = {probeEnvironment};
