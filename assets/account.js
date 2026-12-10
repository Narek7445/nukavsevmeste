(() => {
  'use strict';
  const API='https://api.nukavsevmeste.org';
  const css=document.createElement('style');
  css.textContent='.account-nav-link{display:inline-flex!important;align-items:center;gap:7px;padding:9px 13px!important;border:1px solid #d7b36c!important;border-radius:999px!important;color:#f0c879!important;background:#17131d!important;font-weight:700!important;text-decoration:none!important;white-space:nowrap}.account-nav-link:before{content:"♙";font-size:15px}.account-floating{position:fixed;z-index:1000;top:14px;right:14px;box-shadow:0 5px 24px #0005}';
  document.head.appendChild(css);
  const link=document.createElement('a');link.href='/account/';link.className='account-nav-link';link.textContent='Аккаунт';
  const nav=document.querySelector('nav.site-menu,nav.nav .links,nav.nav .nav-links,nav.nav > div,nav[aria-label]');
  if(nav&&!nav.hidden) nav.appendChild(link); else {link.classList.add('account-floating');document.body.appendChild(link)}
  fetch(API+'/api/auth/me',{credentials:'include',cache:'no-store'}).then(r=>r.ok?r.json():null).then(d=>{if(d?.authenticated&&d.user)link.textContent=d.user.username}).catch(()=>{});
})();