const retry=document.getElementById('retry')
retry.onclick=()=>{
 if(navigator.onLine)location.replace(retry.dataset.target)
 else document.querySelector('[role=status]').textContent='网络仍不可用，稍后再试。'
}
