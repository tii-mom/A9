import site from '../candidate/T9/_worker.js'
import api from './worker.mjs'
export {Campaign} from './worker.mjs'
export default {fetch(req,env){
 return site.fetch(req,{ASSETS:env.ASSETS,T9_V43:{fetch:r=>api.fetch(r,env)}})
}}
