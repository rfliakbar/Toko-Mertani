(function () {
'use strict';
var VERSION=6;
if (window.MertaniFilterToolbar && window.MertaniFilterToolbar.version >= VERSION) return;
var COLLAPSE_AFTER=100, REVEAL_DELTA=8, TOP_RESET=20, COOLDOWN=250;
var MOBILE_QUERY='(max-width: 767px)', mobileMedia=window.matchMedia?window.matchMedia(MOBILE_QUERY):null;
var MOBILE_COLLAPSE_AFTER=88, MOBILE_COLLAPSE_DELTA=22, MOBILE_REVEAL_DELTA=6, MOBILE_TOP_RESET=24, MOBILE_COOLDOWN=140;
var bars=new Set(), roots=new Map(), transitionHandlers=new Map();
function isMobile(){return !!(mobileMedia&&mobileMedia.matches);}
function visible(el){return !!(el&&el.isConnected&&el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden');}
function getScrollRoot(el){
 var p=el.parentElement;
 while(p&&p!==document.body&&p!==document.documentElement){if(/(auto|scroll|overlay)/.test(getComputedStyle(p).overflowY))return p;p=p.parentElement;}
 var scroller=document.querySelector('.tm-content');
 if(scroller&&/(auto|scroll|overlay)/.test(getComputedStyle(scroller).overflowY))return scroller;
 return window;
}
function scrollY(root){return root===window?(window.scrollY||window.pageYOffset||document.documentElement.scrollTop||0):root.scrollTop;}
function setExpanded(bar,expanded){
 if(!bar)return;
 var collapsed=bar.classList.contains('tm-filter-collapsed');
 if(collapsed===!expanded){
  if(isMobile()&&!expanded)bar.classList.remove('tm-filter-expanding');
  return;
 }
 /* Mobile path: class-only compositor animation. No geometry reads/writes. */
 if(isMobile()){
  bar.hidden=false;
  bar.classList.add('tm-filter-animating');
  if(expanded){
   bar.inert=false;bar.removeAttribute('aria-hidden');
   bar.classList.add('tm-filter-expanding');
   requestAnimationFrame(function(){
    if(!bar.isConnected||!bar.classList.contains('tm-filter-expanding'))return;
    bar.classList.remove('tm-filter-expanding','tm-filter-collapsed');
   });
  }else{
   bar.classList.remove('tm-filter-expanding');
   bar.inert=true;bar.setAttribute('aria-hidden','true');bar.classList.add('tm-filter-collapsed');
  }
  return;
 }
 /* Desktop retains the measured-height behavior. */
 if(expanded){
  bar.hidden=false;bar.inert=false;bar.removeAttribute('aria-hidden');bar.style.height='0px';bar.classList.remove('tm-filter-collapsed');
  requestAnimationFrame(function(){if(!bar.isConnected||bar.classList.contains('tm-filter-collapsed'))return;var h=bar.scrollHeight;if(h>0)bar.style.height=h+'px';else bar.style.height='';});
 }else{
  if(!bar.getClientRects().length)return;
  var h=bar.getBoundingClientRect().height;
  if(h<=0){bar.classList.add('tm-filter-collapsed');bar.inert=true;bar.setAttribute('aria-hidden','true');bar.hidden=true;bar.style.height='0px';return;}
  bar.style.height=h+'px';bar.inert=true;bar.setAttribute('aria-hidden','true');
  requestAnimationFrame(function(){if(!bar.isConnected||bar.classList.contains('tm-filter-collapsed'))return;bar.classList.add('tm-filter-collapsed');bar.style.height='0px';});
 }
}
function handleRoot(root){
 var s=roots.get(root);if(!s||s.frame)return;
 s.frame=requestAnimationFrame(function(){
  s.frame=0;
  var y=scrollY(root),d=y-s.previousY,now=performance.now(),mobile=isMobile();
  var collapseAfter=mobile?MOBILE_COLLAPSE_AFTER:COLLAPSE_AFTER;
  var revealDelta=mobile?MOBILE_REVEAL_DELTA:REVEAL_DELTA;
  var topReset=mobile?MOBILE_TOP_RESET:TOP_RESET;
  var cooldown=mobile?MOBILE_COOLDOWN:COOLDOWN;
  if(y<=topReset){
   s.upwardDistance=0;s.downwardDistance=0;s.direction=0;s.lastChange=0;
   s.bars.forEach(function(b){setExpanded(b,true);});
  }else if(d<0){
   if(s.direction!==-1){s.upwardDistance=0;s.downwardDistance=0;s.direction=-1;}
   s.upwardDistance+=-d;
   var hasExpanded=false;s.bars.forEach(function(b){if(!b.classList.contains('tm-filter-collapsed'))hasExpanded=true;});
   if(hasExpanded)s.upwardDistance=0;
   if(s.upwardDistance>=revealDelta&&now-s.lastChange>=cooldown){
    var changed=false;s.bars.forEach(function(b){if(b.classList.contains('tm-filter-collapsed')){setExpanded(b,true);changed=true;}});
    if(changed)s.lastChange=now;s.upwardDistance=0;
   }
  }else if(d>0){
   if(s.direction!==1){s.downwardDistance=0;s.upwardDistance=0;s.direction=1;}
   s.downwardDistance+=d;
   var allCollapsed=true;s.bars.forEach(function(b){if(!b.classList.contains('tm-filter-collapsed'))allCollapsed=false;});
   if(allCollapsed)s.downwardDistance=0;
   var required=mobile?MOBILE_COLLAPSE_DELTA:1;
   if(y>collapseAfter&&s.downwardDistance>=required&&now-s.lastChange>=cooldown){
    var changed=false;s.bars.forEach(function(b){if(!b.classList.contains('tm-filter-collapsed')){setExpanded(b,false);changed=true;}});
    if(changed)s.lastChange=now;s.downwardDistance=0;
   }
  }
  s.previousY=y;
 });
}
function attachRoot(root,bar){
 var s=roots.get(root);
 if(!s){s={bars:new Set(),previousY:scrollY(root),upwardDistance:0,downwardDistance:0,direction:0,lastChange:0,frame:0,listener:null};s.listener=function(){handleRoot(root);};roots.set(root,s);root.addEventListener('scroll',s.listener,{passive:true});}
 s.bars.add(bar);if(scrollY(root)>(isMobile()?MOBILE_COLLAPSE_AFTER:COLLAPSE_AFTER))setExpanded(bar,false);
}
function register(bar){
 if(typeof bar==='string')bar=document.querySelector(bar);
 if(!bar||bars.has(bar))return bar||null;
 bars.add(bar);bar.classList.add('tm-filter-ready');attachRoot(getScrollRoot(bar),bar);
 var onTransitionEnd=function(e){
  if(e.target!==bar)return;
  if(isMobile()){if(e.propertyName!=='transform')return;if(bar.classList.contains('tm-filter-collapsed'))bar.hidden=true;bar.classList.remove('tm-filter-animating');return;}
  if(e.propertyName!=='height')return;
  if(bar.classList.contains('tm-filter-collapsed'))bar.hidden=true;
  else if(Math.abs(bar.getBoundingClientRect().height-bar.scrollHeight)<2)bar.style.height='';
 };
 bar.addEventListener('transitionend',onTransitionEnd);transitionHandlers.set(bar,onTransitionEnd);return bar;
}
function syncVisibleBars(){
 bars.forEach(function(bar){if(!bar.isConnected||!visible(bar))return;var y=scrollY(getScrollRoot(bar));if(y<=(isMobile()?MOBILE_TOP_RESET:TOP_RESET))setExpanded(bar,true);else if(y>(isMobile()?MOBILE_COLLAPSE_AFTER:COLLAPSE_AFTER))setExpanded(bar,false);});
}
function syncStickyTitle(){
 var fixed=document.getElementById('page-title');
 if(!visible(fixed))fixed=Array.prototype.slice.call(document.querySelectorAll('.tm-topbar h1')).find(visible)||document.getElementById('gudang-page-title');
 if(visible(fixed)){document.querySelectorAll('.tm-sticky-page-title').forEach(function(n){n.classList.remove('tm-sticky-page-title');});return;}
 var root=document.querySelector('.tm-content')||document.querySelector('main')||document.body;
 var candidates=Array.prototype.slice.call(root.querySelectorAll('h1,h2'));
 var title=candidates.find(function(n){if(!visible(n)||n.closest('[role="dialog"],[aria-modal="true"]'))return false;var s=n.closest('section');return !s||visible(s);});
 var stickyNode=title;
 if(title&&title.parentElement){var wrapper=title.parentElement;if(wrapper.parentElement&&getComputedStyle(wrapper.parentElement).display==='flex')stickyNode=wrapper.parentElement;else if(getComputedStyle(wrapper).display==='flex')stickyNode=wrapper;}
 document.querySelectorAll('.tm-sticky-page-title').forEach(function(n){if(n!==stickyNode)n.classList.remove('tm-sticky-page-title');});
 if(stickyNode)stickyNode.classList.add('tm-sticky-page-title');
}
function onTabNavigation(e){if(!e.target.closest||!e.target.closest('[data-tab],[data-cashier-tab],[data-view],[onclick*="switchTab"],[onclick*="showCashierTab"]'))return;requestAnimationFrame(function(){syncVisibleBars();syncStickyTitle();requestAnimationFrame(syncStickyTitle);});}
function init(){document.querySelectorAll('[data-scroll-filter]').forEach(register);syncStickyTitle();document.addEventListener('click',onTabNavigation);}
function destroy(){
 document.removeEventListener('click',onTabNavigation);
 roots.forEach(function(s,r){if(s.frame)cancelAnimationFrame(s.frame);r.removeEventListener('scroll',s.listener);});roots.clear();
 bars.forEach(function(bar){var handler=transitionHandlers.get(bar);if(handler)bar.removeEventListener('transitionend',handler);});
 transitionHandlers.clear();bars.clear();document.querySelectorAll('.tm-sticky-page-title').forEach(function(n){n.classList.remove('tm-sticky-page-title');});
}
window.MertaniFilterToolbar={register:register,init:init,destroy:destroy,syncStickyTitle:syncStickyTitle,version:VERSION};
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();