const assert=require('node:assert/strict')
const http=require('node:http')
const net=require('node:net')
const path=require('node:path')
const fs=require('node:fs')
const os=require('node:os')
const {spawn}=require('node:child_process')
const {mkdtemp,rm}=require('node:fs/promises')

const appDir=path.resolve(__dirname,'app')
const password='DeploySmokePass_2026!'

function freePort(){
 return new Promise((resolve,reject)=>{
  const socket=net.createServer()
  socket.once('error',reject)
  socket.listen(0,'127.0.0.1',()=>{const port=socket.address().port;socket.close(error=>error?reject(error):resolve(port))})
 })
}

function request(port,host,route,{method='GET',body,cookie,origin}={}){
 return new Promise((resolve,reject)=>{
  const payload=body===undefined?null:Buffer.from(JSON.stringify(body))
  const headers={Host:host}
  if(cookie)headers.Cookie=cookie
  if(origin)headers.Origin=origin
  if(payload){headers['Content-Type']='application/json';headers['Content-Length']=payload.length}
  const req=http.request({hostname:'127.0.0.1',port,path:route,method,headers},res=>{
   const chunks=[]
   res.on('data',chunk=>chunks.push(chunk))
   res.on('end',()=>{
    const text=Buffer.concat(chunks).toString()
    let json=null
    try{json=JSON.parse(text)}catch{}
    resolve({status:res.statusCode,headers:res.headers,text,json})
   })
  })
  req.once('error',reject)
  if(payload)req.write(payload)
  req.end()
 })
}

function launch(port,dataDir,origin,adminPassword){
 const env={...process.env,NODE_ENV:'production',PORT:String(port),BIND_HOST:'0.0.0.0',PUBLIC_ORIGIN:origin,DATA_DIR:dataDir,ADMIN_INITIAL_PASSWORD:adminPassword}
 const child=spawn(process.execPath,['server.cjs'],{cwd:appDir,env,stdio:['ignore','ignore','pipe']})
 let stderr=''
 child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-8000)})
 return{child,getStderr:()=>stderr}
}

async function waitForHealth(port){
 for(let attempt=0;attempt<80;attempt++){
  try{const response=await request(port,'deploy-smoke.invalid','/healthz');if(response.status===200)return}catch{}
  await new Promise(resolve=>setTimeout(resolve,100))
 }
 throw new Error('서버가 준비 상태가 되지 않았습니다.')
}

async function stop(child){
 if(child.exitCode!==null)return
 child.kill('SIGTERM')
 await Promise.race([new Promise(resolve=>child.once('exit',resolve)),new Promise(resolve=>setTimeout(resolve,5000))])
 if(child.exitCode===null)child.kill('SIGKILL')
}

async function main(){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'baewoom-deploy-check-'))
 const port=await freePort()
 const origin='https://deploy-smoke.example'
 const host=new URL(origin).host
 let running
 try{
  running=launch(port,dataDir,origin,password)
  await waitForHealth(port)

  let result=await request(port,host,'/',{origin})
  assert.equal(result.status,200,'로그인 화면을 제공해야 합니다.')
  assert.match(result.text,/관리자 로그인/)

  result=await request(port,host,'/api/login',{method:'POST',origin,body:{username:'admin',password,role:'admin'}})
  assert.equal(result.status,200,'초기 관리자가 로그인되어야 합니다.')
  let adminCookie=result.headers['set-cookie']?.[0]?.split(';')[0]
  assert.ok(adminCookie,'관리자 세션 쿠키가 발급되어야 합니다.')
  assert.match(result.headers['set-cookie'][0],/HttpOnly/)
  assert.match(result.headers['set-cookie'][0],/Secure/)

  result=await request(port,host,'/',{cookie:adminCookie,origin})
  assert.match(result.text,/새 비밀번호를 설정해 주세요/,'첫 로그인은 비밀번호 변경을 요구해야 합니다.')
  result=await request(port,host,'/api/change-password',{method:'POST',origin,cookie:adminCookie,body:{password:'AdminChanged_2026!'}})
  assert.equal(result.status,200,'관리자 비밀번호를 변경할 수 있어야 합니다.')
  adminCookie=result.headers['set-cookie']?.[0]?.split(';')[0]
  assert.ok(adminCookie)

  result=await request(port,host,'/api/signup',{method:'POST',origin,body:{username:'teacher-smoke',grade:4,room:2,password:'TeacherSmoke_2026!',role:'apply'}})
  assert.equal(result.status,200,'교사 가입 신청을 접수해야 합니다.')
  result=await request(port,host,'/api/login',{method:'POST',origin,body:{username:'teacher-smoke',password:'TeacherSmoke_2026!',role:'teacher'}})
  assert.equal(result.status,403,'승인 전 교사 로그인을 막아야 합니다.')

  result=await request(port,host,'/api/accounts',{cookie:adminCookie,origin})
  const pending=result.json.users.find(user=>user.username==='teacher-smoke')
  assert.ok(pending,'승인 대기 계정을 보여줘야 합니다.')
  result=await request(port,host,'/api/accounts',{method:'POST',origin,cookie:adminCookie,body:{action:'approve',uid:pending.uid}})
  assert.equal(result.status,200,'관리자가 가입 신청을 승인해야 합니다.')

  result=await request(port,host,'/api/login',{method:'POST',origin,body:{username:'teacher-smoke',password:'TeacherSmoke_2026!',role:'teacher'}})
  assert.equal(result.status,200,'승인된 교사가 로그인되어야 합니다.')
  let teacherCookie=result.headers['set-cookie']?.[0]?.split(';')[0]
  result=await request(port,host,'/api/assessment/directory',{method:'POST',origin,cookie:teacherCookie,body:{revision:0,rows:[{no:'1',name:'테스트 학생',gender:'미기록',movement:'재학'}]}})
  assert.equal(result.status,200,'학생 명단을 저장해야 합니다.')
  result=await request(port,host,'/api/records',{method:'POST',origin,cookie:teacherCookie,body:{student:'1',gender:'미기록',date:'2026-01-15',category:'교과 지도',place:'교실',title:'배포 점검 기록',observation:'가상 테스트 자료',support:'',followup:'',status:'done'}})
  assert.equal(result.status,200,'교사 기록을 저장해야 합니다.')
  result=await request(port,host,'/api/records',{cookie:teacherCookie,origin})
  assert.equal(result.json.records.length,1)

  result=await request(port,host,'/api/records',{cookie:adminCookie,origin})
  assert.equal(result.status,200)
  assert.equal(result.json.records.length,0,'관리자와 교사 자료가 분리되어야 합니다.')

  result=await request(port,'attacker.example','/',{origin:'https://attacker.example'})
  assert.equal(result.status,403,'허용되지 않은 Host/Origin을 차단해야 합니다.')

  await stop(running.child)
  running=null
  running=launch(port,dataDir,origin,password)
  await waitForHealth(port)
  result=await request(port,host,'/api/login',{method:'POST',origin,body:{username:'teacher-smoke',password:'TeacherSmoke_2026!',role:'teacher'}})
  assert.equal(result.status,200,'재시작 후 교사 계정이 유지되어야 합니다.')
  teacherCookie=result.headers['set-cookie']?.[0]?.split(';')[0]
  result=await request(port,host,'/api/records',{cookie:teacherCookie,origin})
  assert.equal(result.json.records.length,1,'재시작 후 기록이 유지되어야 합니다.')

  console.log('배포 스모크 테스트 통과: HTTPS 쿠키, 최초 관리자 변경, 승인 흐름, 계정 자료 분리, Host 차단, 재시작 후 자료 보존')
 }finally{
  if(running)await stop(running.child)
  await rm(dataDir,{recursive:true,force:true})
 }
}

main().catch(error=>{console.error('배포 스모크 테스트 실패:',error.message);process.exitCode=1})
