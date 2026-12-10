// Server-rendered HTML views for DS Bot Cloud Auth OAuth 2.0 / OIDC authorization flows.
// All dynamic strings are strictly HTML-escaped. Consent/login/error pages emit zero JavaScript;
// only the mobile handoff page optionally attaches a static, per-request nonce-locked script.

const SCOPE_DESCRIPTIONS = Object.freeze({
  openid: 'Verify your DS Bot account ID (sub)',
  profile: 'Read your display name and avatar',
  email: 'Read your verified email address (if available)',
})

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/

export function htmlResponse(html, { status = 200, redirectOrigin = null, scriptNonce = null, extraHeaders = {} } = {}) {
  const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'self'"
  const safeNonce = typeof scriptNonce === 'string' && NONCE_RE.test(scriptNonce) ? scriptNonce : null
  const csp = [
    "default-src 'none'",
    ...(safeNonce ? [`script-src 'nonce-${safeNonce}'`] : []),
    "style-src 'unsafe-inline'",
    'img-src https:',
    `form-action ${formAction}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ')

  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    // Use same-origin (not no-referrer) so browsers send the real Origin header on same-origin
    // consent form POSTs instead of "Origin: null", while still stripping Referer cross-origin.
    'referrer-policy': 'same-origin',
    'content-security-policy': csp,
  })
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) headers.set(k, String(v))
  }
  return new Response(html, { status, headers })
}

// DS Bot's signature Whale mark (matching ds-bot/src/shared/characters.js).
const WHALE_BODY_PATH = 'M65.3 20.9l5.1 .1 4.8 .9 4.8 1.7 4.3 2.3 3.8 3.1 3 3.4 2.3 3.8 1.6 4.3 .9 4.3 0 4.8-.8 4.8-1.4 4.3-2.3 4.3-3.2 4.3-3.4 3.3-4.3 3.1-7.2 3.5-7.6 1.7-7.2 .1-9.6-1.6-3.3-1-2.9-1.7-8.8-8.9-6-4.7-3.3-.5-7.7 1.1-4.8-.1-4.7-1.2-1.9-1.2-1-1-.5-1.5 .4-1.4 1.1-1.3 1.9-1.3 4.7-1.5 7.7-.6 1.1-.5 .7-1 0-1.4-2.8-7.2-1.2-5.3-.1-4.3 .4-1.4 .9-1.2 1.9-.2 2 1 2.2 2.3 2.2 3.4 3.2 7.6 1.9 9.7 .5-.1 1.1-7.2 1.8-4.8 3.2-5.2 3.9-4.3 4.9-3.9 5.6-2.9 5.8-1.9z'
const WHALE_BELLY_PATH = 'M93.3 55.8l1-.3 .1 1.2-2.4 5.3-3.4 4.8-3.8 3.8-4.8 3.4-5.7 2.8-4.8 1.5-4.8 .4 20.1-17.4 5.2-3.7z'

function renderBrandMark({ size = 48, badge = null, hero = false, interactive = false } = {}) {
  const badgeHtml = badge === 'ok'
    ? `<span class="mark-badge mark-badge-ok" aria-hidden="true"><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5 6.5 11.5 12.5 4.8"/></svg></span>`
    : badge === 'err'
      ? `<span class="mark-badge mark-badge-err" aria-hidden="true"><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"/></svg></span>`
      : ''
  const cls = `mark-wrap${hero ? ' mark-wrap-hero' : ''}${hero && interactive ? ' mark-wrap-interactive' : ''}`
  const attrs = hero && interactive ? ' id="dsb-whale" role="button" tabindex="-1" aria-label="DS Bot"' : ''
  const svgA11y = hero && interactive ? ' aria-hidden="true"' : ' role="img" aria-label="DS Bot"'
  const eyesGroupAttr = hero && interactive ? ' id="dsb-eyes"' : ''
  const tiltAttr = hero && interactive ? ' id="dsb-whale-tilt"' : ''
  return `<div class="${cls}"${attrs} style="width:${size}px;height:${size}px">
    <div class="mark-body">
      <div class="mark-tilt"${tiltAttr}>
        <svg class="mark-svg" viewBox="0 0 100 100" width="${size}" height="${size}"${svgA11y}>
          <defs>
            <mask id="dsb-whale-eyes">
              <rect width="100" height="100" fill="#fff"/>
              <g${eyesGroupAttr}>
                <g class="mark-eye" transform="translate(72.5 48.4) rotate(-15.8)"><rect x="-4.65" y="-11.5" width="9.3" height="23" rx="4.65" fill="#000"/></g>
                <g class="mark-eye" transform="translate(85.6 43.4) rotate(-21.2)"><rect x="-3.5" y="-11.45" width="7" height="22.9" rx="3.5" fill="#000"/></g>
              </g>
            </mask>
          </defs>
          <g mask="url(#dsb-whale-eyes)">
            <path d="${WHALE_BODY_PATH}" fill="var(--accent)"/>
            <path d="${WHALE_BELLY_PATH}" fill="#ffffff" fill-opacity="0.92"/>
          </g>
        </svg>
        ${badgeHtml}
      </div>
    </div>
  </div>`
}

// 100% static interactive 3D optical lens dot-matrix, Whale gaze tracking & one-tap copy script (zero dynamic data interpolated).
// Protected by per-request cryptographic CSP nonce; degrades cleanly when JS is disabled.
const HANDOFF_INTERACTIVE_SCRIPT = `(function(){
  var stage=document.querySelector('main.stage');
  var canvas=document.getElementById('dsb-fx');
  var whale=document.getElementById('dsb-whale');
  var whaleTilt=document.getElementById('dsb-whale-tilt');
  var whaleEyes=document.getElementById('dsb-eyes');
  var cta=document.querySelector('a.btn-primary');
  var copyBtn=document.getElementById('dsb-copy-btn');
  var cbBox=document.getElementById('dsb-callback-box');
  var reduceMotion=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var darkQuery=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)');
  var triggerWave=null;

  function isDark(){
    if(document.documentElement.dataset.theme==='dark')return true;
    if(document.documentElement.dataset.theme==='light')return false;
    return !!(darkQuery&&darkQuery.matches);
  }

  function pokeWhale(){
    if(!whale)return;
    whale.classList.remove('is-poked');
    void whale.offsetWidth;
    whale.classList.add('is-poked');
  }

  function blinkWhale(){
    if(!whale||reduceMotion)return;
    whale.classList.remove('is-blinking');
    void whale.offsetWidth;
    whale.classList.add('is-blinking');
  }

  var ctx=canvas&&canvas.getContext?canvas.getContext('2d'):null;
  if(ctx){
    var hasEllipse=typeof ctx.ellipse==='function';
    var w=0,h=0,dpr=1,gap=24,lensR=165;
    var lx=0,ly=0,tx=0,ty=0;
    var strength=0.48,targetStrength=0.48;
    var eyeX=0,eyeY=0,bodyX=0,bodyY=0,bodyRot=0;
    var pointerActive=false,pointerDown=false,ctaHover=false;
    var waves=[];
    var rafId=0;
    var blinkTimer=0;

    function anchorPos(){
      if(whale){
        var r=whale.getBoundingClientRect();
        if(r.width>0)return {x:r.left+r.width/2,y:r.top+r.height/2};
      }
      return {x:w*0.5,y:h*0.34};
    }

    function resize(){
      dpr=Math.min(window.devicePixelRatio||1,2);
      w=window.innerWidth||390;
      h=window.innerHeight||740;
      gap=w<640?22:(w>1600?28:24);
      lensR=Math.min(185,Math.max(135,Math.min(w,h)*0.30));
      canvas.width=Math.round(w*dpr);
      canvas.height=Math.round(h*dpr);
      canvas.style.width=w+'px';
      canvas.style.height=h+'px';
      ctx.setTransform(dpr,0,0,dpr,0,0);
      if(!pointerActive){
        var a=anchorPos();
        tx=a.x;ty=a.y;
        if(lx===0&&ly===0){lx=tx;ly=ty;}
      }
    }

    function spawnWave(x,y,opts){
      if(reduceMotion)return;
      opts=opts||{};
      if(waves.length>4)waves.shift();
      waves.push({
        x:x,y:y,
        r:0,
        maxR:opts.maxR||Math.max(w,h)*0.62,
        speed:opts.speed||5.8,
        band:opts.band||58,
        amp:opts.amp||0.56,
        green:!!opts.green
      });
    }

    function scheduleBlink(){
      clearTimeout(blinkTimer);
      if(reduceMotion||!whale)return;
      blinkTimer=setTimeout(function(){
        if(!document.hidden)blinkWhale();
        scheduleBlink();
      },4200+Math.round(Math.random()*2800));
    }

    function updateWhale(a,t){
      if(!whale)return;
      var lookX=0,lookY=0,leanX=0,leanY=0,leanRot=0;
      if(!reduceMotion){
        var gx=lx-a.x,gy=ly-a.y;
        if(ctaHover&&cta){
          var cr=cta.getBoundingClientRect();
          gx=(cr.left+cr.width/2)-a.x;
          gy=(cr.top+cr.height/2)-a.y;
        }
        if(pointerActive||ctaHover){
          var nx=gx/(Math.abs(gx)+135);
          var ny=gy/(Math.abs(gy)+135);
          lookX=nx<0?nx*4.2:nx*2.6;
          lookY=ny*3.0;
          leanX=nx*4.5;
          leanY=ny*3.2;
          leanRot=nx*3.8;
        }else{
          lookX=Math.sin(t*0.55)*1.1-0.3;
          lookY=Math.sin(t*1.1)*0.55;
        }
      }
      eyeX+=(lookX-eyeX)*0.15;
      eyeY+=(lookY-eyeY)*0.15;
      bodyX+=(leanX-bodyX)*0.11;
      bodyY+=(leanY-bodyY)*0.11;
      bodyRot+=(leanRot-bodyRot)*0.11;

      if(whaleEyes){
        whaleEyes.setAttribute('transform','translate('+eyeX.toFixed(2)+' '+eyeY.toFixed(2)+')');
      }
      if(whaleTilt){
        whaleTilt.style.transform='translate3d('+bodyX.toFixed(2)+'px,'+bodyY.toFixed(2)+'px,0) rotate('+bodyRot.toFixed(2)+'deg)';
      }
    }

    function drawFrame(ts){
      ctx.clearRect(0,0,w,h);
      var t=(ts||0)*0.001;
      var dark=isDark();
      var anchor=anchorPos();

      if(!pointerActive){
        if(reduceMotion){
          tx=anchor.x;ty=anchor.y;
        }else{
          tx=anchor.x+Math.sin(t*0.55)*22;
          ty=anchor.y+Math.sin(t*1.1)*10;
        }
        targetStrength=0.46;
      }

      if(reduceMotion){
        lx=tx;ly=ty;strength=0.46;
      }else{
        lx+=(tx-lx)*0.14;
        ly+=(ty-ly)*0.14;
        strength+=(targetStrength-strength)*0.12;
      }

      updateWhale(anchor,t);

      for(var wi=waves.length-1;wi>=0;wi--){
        var wv=waves[wi];
        wv.r+=wv.speed;
        if(wv.r-wv.band>wv.maxR)waves.splice(wi,1);
      }

      var glow=ctx.createRadialGradient(lx,ly,0,lx,ly,lensR*1.05);
      if(dark){
        glow.addColorStop(0,'rgba(91,123,255,'+(0.095*strength).toFixed(3)+')');
        glow.addColorStop(0.55,'rgba(77,107,254,'+(0.03*strength).toFixed(3)+')');
        glow.addColorStop(1,'rgba(77,107,254,0)');
      }else{
        glow.addColorStop(0,'rgba(77,107,254,'+(0.048*strength).toFixed(3)+')');
        glow.addColorStop(0.55,'rgba(77,107,254,'+(0.014*strength).toFixed(3)+')');
        glow.addColorStop(1,'rgba(77,107,254,0)');
      }
      ctx.fillStyle=glow;
      ctx.fillRect(0,0,w,h);

      var ox=((w%gap)*0.5);
      var oy=((h%gap)*0.5);
      var baseR=1.05;
      var focal=3.4;
      var invR=1/lensR;
      var halfPi=Math.PI*0.5;
      var twoPi=Math.PI*2;
      var whaleClearR=52;
      var whaleClearR2=whaleClearR*whaleClearR;

      var restAlpha=dark?0.11:0.085;
      var restFill=dark?'rgba(148,168,255,'+restAlpha+')':'rgba(11,13,19,'+restAlpha+')';
      var bR=dark?136:22, bG=dark?156:30, bB=dark?224:50;
      var aR=dark?104:77, aG=dark?138:107, aB=dark?255:254;
      var sR=dark?210:136, sG=dark?226:164, sB=dark?255:255;

      ctx.fillStyle=restFill;
      ctx.beginPath();

      var activeCount=0;
      var ax=[],ay=[],arx=[],ary=[],aang=[],ar=[],ag=[],ab=[],aa=[];

      for(var gy=oy;gy<=h+gap;gy+=gap){
        for(var gx=ox;gx<=w+gap;gx+=gap){
          var dx=gx-lx,dy=gy-ly;
          var d2=dx*dx+dy*dy;
          var inLens=d2<lensR*lensR;
          var wz=0,wPushX=0,wPushY=0,wGreen=0;

          if(waves.length>0){
            for(var k=0;k<waves.length;k++){
              var wg=waves[k];
              var wdx=gx-wg.x,wdy=gy-wg.y;
              var wd=Math.sqrt(wdx*wdx+wdy*wdy);
              var delta=Math.abs(wd-wg.r);
              if(delta<wg.band){
                var env=Math.cos((delta/wg.band)*halfPi);
                var fade=Math.max(0,1-wg.r/wg.maxR);
                var contrib=env*env*fade*wg.amp;
                if(contrib>0.008){
                  wz+=contrib;
                  if(wd>0.5){
                    var push=contrib*6.5;
                    wPushX+=(wdx/wd)*push;
                    wPushY+=(wdy/wd)*push;
                  }
                  if(wg.green)wGreen=Math.max(wGreen,contrib);
                }
              }
            }
          }

          var wdxA=gx-anchor.x,wdyA=gy-anchor.y;
          var whaleD2=wdxA*wdxA+wdyA*wdyA;
          var inWhaleHalo=whale&&whaleD2<whaleClearR2;

          if(!inLens&&wz<0.01&&!inWhaleHalo){
            ctx.moveTo(gx+baseR,gy);
            ctx.arc(gx,gy,baseR,0,twoPi);
            continue;
          }

          var px=gx+wPushX,py=gy+wPushY;
          var zLens=0,slope=0,spec=0,ang=0;

          if(inLens){
            var dist=Math.sqrt(d2);
            var u=dist*invR;
            var dome=Math.cos(u*halfPi);
            zLens=Math.pow(dome,1.45)*strength;
            var effZ=Math.min(0.95,zLens)*0.72;
            var persp=focal/(focal-effZ);
            px=lx+dx*persp+wPushX;
            py=ly+dy*persp+wPushY;
            slope=Math.sin(u*Math.PI)*Math.min(1,strength);
            if(dist>0.5){
              var ux=dx/dist,uy=dy/dist;
              var nx=ux*slope*0.58,ny=uy*slope*0.58;
              var nz=Math.sqrt(Math.max(0.2,1-nx*nx-ny*ny));
              var light=Math.max(0,nx*-0.42+ny*-0.5+nz*0.76);
              spec=Math.pow(light,3.4)*Math.min(1,zLens);
              ang=Math.atan2(dy,dx);
            }else{
              spec=0.5*Math.min(1,zLens);
            }
          }

          var totalZ=Math.min(1.05,zLens+wz*0.75);
          var dotR=baseR*(1+zLens*0.78+wz*0.65);
          var radScale=1-Math.min(0.20,slope*0.18);

          var tint=Math.min(1,totalZ*0.95);
          var cr=bR+(aR-bR)*tint;
          var cg=bG+(aG-bG)*tint;
          var cb=bB+(aB-bB)*tint;

          if(spec>0.01){
            var sp=Math.min(1,spec*(dark?0.62:0.38));
            cr+=(sR-cr)*sp;
            cg+=(sG-cg)*sp;
            cb+=(sB-cb)*sp;
          }
          if(wGreen>0.01){
            var gm=Math.min(1,wGreen*1.35);
            cr+=(0-cr)*gm;
            cg+=(201-cg)*gm;
            cb+=(114-cb)*gm;
          }

          var alpha=restAlpha+Math.min(dark?0.42:0.35,totalZ*(dark?0.36:0.30)+spec*0.09);

          // Softly clear dots right beneath the Whale body so its cutout eyes stay crisp
          if(whale){
            var pdxA=px-anchor.x,pdyA=py-anchor.y;
            var pWhaleD2=pdxA*pdxA+pdyA*pdyA;
            if(pWhaleD2<whaleClearR2){
              var wdNorm=Math.sqrt(pWhaleD2)/whaleClearR;
              var fadeOut=wdNorm<0.52?0:(wdNorm-0.52)/0.48;
              alpha*=fadeOut*fadeOut;
              if(alpha<0.012)continue;
            }
          }

          ax[activeCount]=px;
          ay[activeCount]=py;
          arx[activeCount]=dotR*radScale;
          ary[activeCount]=dotR;
          aang[activeCount]=ang;
          ar[activeCount]=Math.round(cr);
          ag[activeCount]=Math.round(cg);
          ab[activeCount]=Math.round(cb);
          aa[activeCount]=alpha;
          activeCount++;
        }
      }
      ctx.fill();

      for(var idx=0;idx<activeCount;idx++){
        ctx.fillStyle='rgba('+ar[idx]+','+ag[idx]+','+ab[idx]+','+aa[idx].toFixed(3)+')';
        ctx.beginPath();
        if(hasEllipse&&Math.abs(arx[idx]-ary[idx])>0.06){
          ctx.ellipse(ax[idx],ay[idx],arx[idx],ary[idx],aang[idx],0,twoPi);
        }else{
          ctx.arc(ax[idx],ay[idx],ary[idx],0,twoPi);
        }
        ctx.fill();
      }

      if(!reduceMotion&&!document.hidden){
        rafId=requestAnimationFrame(drawFrame);
      }
    }

    function startLoop(){
      if(rafId)cancelAnimationFrame(rafId);
      if(reduceMotion){drawFrame(0);return;}
      if(!document.hidden)rafId=requestAnimationFrame(drawFrame);
    }

    triggerWave=spawnWave;
    resize();
    startLoop();
    scheduleBlink();

    window.addEventListener('resize',function(){resize();if(reduceMotion)drawFrame(0);});
    document.addEventListener('visibilitychange',function(){
      if(document.hidden&&rafId){cancelAnimationFrame(rafId);rafId=0;}
      else if(!document.hidden&&!reduceMotion&&!rafId){rafId=requestAnimationFrame(drawFrame);}
    });

    if(whale&&stage&&stage.dataset.ok==='1'&&!reduceMotion){
      setTimeout(function(){
        var a=anchorPos();
        pokeWhale();
        spawnWave(a.x,a.y,{amp:0.55,speed:6.0,band:62});
      },160);
    }

    var releaseTimer=0;
    function resetPointer(){
      clearTimeout(releaseTimer);
      pointerActive=false;
      pointerDown=false;
    }
    window.addEventListener('pointermove',function(e){
      clearTimeout(releaseTimer);
      tx=e.clientX;ty=e.clientY;
      pointerActive=true;
      targetStrength=pointerDown?1.05:0.90;
    },{passive:true});
    document.documentElement.addEventListener('pointerleave',resetPointer);
    window.addEventListener('blur',resetPointer);
    window.addEventListener('pointercancel',resetPointer,{passive:true});
    window.addEventListener('pointerup',function(e){
      pointerDown=false;
      if(e&&e.pointerType==='touch'){
        clearTimeout(releaseTimer);
        releaseTimer=setTimeout(function(){pointerActive=false;},1600);
      }else if(pointerActive){
        targetStrength=0.90;
      }
    },{passive:true});

    if(cta){
      var spawnRipple=function(e){
        if(reduceMotion)return;
        var r=cta.getBoundingClientRect();
        if(r.width<=0||r.height<=0)return;
        var d=Math.max(r.width,r.height)*2.2;
        var rip=document.createElement('span');
        rip.className='md-ripple';
        rip.style.width=d.toFixed(1)+'px';
        rip.style.height=d.toFixed(1)+'px';
        rip.style.left=(e.clientX-r.left-d*0.5).toFixed(1)+'px';
        rip.style.top=(e.clientY-r.top-d*0.5).toFixed(1)+'px';
        cta.appendChild(rip);
        var clean=function(){if(rip.parentNode)rip.parentNode.removeChild(rip);};
        rip.addEventListener('animationend',clean,{once:true});
        setTimeout(clean,650);
      };
      cta.addEventListener('pointerenter',function(){ctaHover=true;});
      cta.addEventListener('pointerleave',function(){ctaHover=false;});
      cta.addEventListener('pointercancel',function(){ctaHover=false;});
      cta.addEventListener('pointerdown',function(e){
        spawnRipple(e);
        pokeWhale();
        spawnWave(e.clientX,e.clientY,{amp:0.52,speed:6.0,band:60});
      },{passive:true});
    }

    if(whale){
      var onWhaleTap=function(e){
        e.stopPropagation();
        pokeWhale();
        var a=anchorPos();
        tx=a.x;ty=a.y;
        spawnWave(a.x,a.y,{amp:0.62,speed:6.2,band:64});
      };
      whale.addEventListener('click',onWhaleTap);
      whale.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();onWhaleTap(e);}});
    }

    document.addEventListener('pointerdown',function(e){
      tx=e.clientX;ty=e.clientY;
      pointerActive=true;
      pointerDown=true;
      targetStrength=1.05;
      if(e.target&&e.target.closest&&e.target.closest('a,button,summary,textarea,input,#dsb-whale'))return;
      spawnWave(e.clientX,e.clientY,{amp:0.52,speed:5.8,band:58});
    },{passive:true});
  }

  if(copyBtn&&cbBox){
    copyBtn.hidden=false;
    var defaultText=copyBtn.textContent;
    var doneText=copyBtn.dataset.done||'Copied';
    var copyTimer=0;
    copyBtn.addEventListener('click',function(){
      var val=cbBox.value||'';
      var onCopied=function(){
        copyBtn.textContent=doneText;
        copyBtn.classList.add('is-copied');
        clearTimeout(copyTimer);
        copyTimer=setTimeout(function(){copyBtn.textContent=defaultText;copyBtn.classList.remove('is-copied');},2200);
        if(triggerWave){
          var r=copyBtn.getBoundingClientRect();
          triggerWave(r.left+r.width/2,r.top+r.height/2,{amp:0.9,speed:6.4,band:70,green:true});
        }
      };
      var fallbackCopy=function(){
        cbBox.focus();
        cbBox.select();
        try{if(cbBox.setSelectionRange)cbBox.setSelectionRange(0,val.length);}catch(_s){}
        try{if(document.execCommand('copy'))onCopied();}catch(_e){}
      };
      if(navigator.clipboard&&navigator.clipboard.writeText){
        var settled=false;
        var clipTimeout=setTimeout(function(){
          if(settled)return;
          settled=true;
          fallbackCopy();
        },1200);
        navigator.clipboard.writeText(val).then(function(){
          if(settled)return;
          settled=true;
          clearTimeout(clipTimeout);
          onCopied();
        },function(){
          if(settled)return;
          settled=true;
          clearTimeout(clipTimeout);
          fallbackCopy();
        });
      }else{
        fallbackCopy();
      }
    });
  }
})();`

function pageShell(title, bodyHtml, { lang = 'en', centered = false, showBrandRow = true, scriptNonce = null, okState = false } = {}) {
  const safeNonce = typeof scriptNonce === 'string' && NONCE_RE.test(scriptNonce) ? scriptNonce : null
  return `<!doctype html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — DS Bot</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --surface: #f5f6f8;
      --surface-hover: #eceef2;
      --line: rgba(11, 13, 19, 0.08);
      --ink: #0b0d13;
      --ink-2: rgba(11, 13, 19, 0.58);
      --ink-3: rgba(11, 13, 19, 0.38);
      --accent: #4d6bfe;
      --glow-1: rgba(77, 107, 254, 0.08);
      --glow-2: rgba(77, 107, 254, 0.025);
      --glow-3: rgba(124, 158, 255, 0.05);
      --whale-drop: drop-shadow(0 16px 24px rgba(22, 32, 90, 0.18));
      --btn-bg: #0b0d13;
      --btn-ink: #ffffff;
      --btn-hover: #222633;
      --md-primary: #0b0d13;
      --md-on-primary: #ffffff;
      --md-elev-1: 0 1px 2px rgba(0, 0, 0, 0.16), 0 1px 3px 1px rgba(0, 0, 0, 0.10);
      --green: #00c972;
      --danger: #e02135;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b0d13;
        --surface: #131722;
        --surface-hover: #1b202e;
        --line: rgba(243, 244, 247, 0.1);
        --ink: #f3f4f7;
        --ink-2: rgba(243, 244, 247, 0.62);
        --ink-3: rgba(243, 244, 247, 0.4);
        --accent: #5b7bff;
        --glow-1: rgba(77, 107, 254, 0.14);
        --glow-2: rgba(77, 107, 254, 0.04);
        --glow-3: rgba(91, 123, 255, 0.07);
        --whale-drop: drop-shadow(0 16px 26px rgba(0, 0, 0, 0.52));
        --btn-bg: #f3f4f7;
        --btn-ink: #0b0d13;
        --btn-hover: #dfe3ec;
        --md-primary: #f3f4f7;
        --md-on-primary: #0b0d13;
        --md-elev-1: 0 1px 2px rgba(0, 0, 0, 0.32), 0 1px 3px 1px rgba(0, 0, 0, 0.18);
        --green: #00c972;
        --danger: #ff5c6c;
      }
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 40px 24px 52px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "HarmonyOS Sans SC", system-ui, sans-serif;
      background-color: var(--bg);
      background-image:
        radial-gradient(560px 420px at 50% 28%, var(--glow-1), var(--glow-2) 50%, transparent 74%),
        radial-gradient(460px 360px at 84% 10%, var(--glow-3), transparent 68%),
        radial-gradient(420px 340px at 14% 88%, var(--glow-2), transparent 70%);
      background-attachment: fixed;
      color: var(--ink);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      overflow-x: hidden;
    }
    .fx-canvas {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 0;
    }
    .stage {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 360px;
    }
    .stage-center {
      text-align: center;
    }
    .brand-row {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      margin: 0 0 24px;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.015em;
      color: var(--ink);
    }
    .mark-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
    }
    .mark-wrap-interactive {
      cursor: pointer;
      user-select: none;
      -webkit-user-select: none;
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
      outline: none;
    }
    .mark-wrap-interactive:focus-visible { border-radius: 50%; box-shadow: 0 0 0 3px var(--accent); }
    .mark-body {
      position: relative;
      display: inline-flex;
      z-index: 1;
    }
    .mark-tilt {
      position: relative;
      display: inline-flex;
      will-change: transform;
    }
    .mark-wrap-hero .mark-body {
      filter: var(--whale-drop);
      animation: dsb-float 5.2s ease-in-out infinite;
    }
    .mark-wrap-interactive .mark-svg {
      transition: transform 220ms cubic-bezier(0.22, 1.4, 0.36, 1);
    }
    .mark-wrap-interactive:hover .mark-svg {
      transform: scale(1.05);
    }
    .mark-wrap-interactive.is-poked .mark-body {
      animation: dsb-poke 560ms cubic-bezier(0.22, 1, 0.36, 1), dsb-float 5.2s ease-in-out 560ms infinite;
    }
    .mark-wrap-interactive.is-poked .mark-eye rect,
    .mark-wrap-interactive.is-blinking .mark-eye rect {
      animation: dsb-blink 240ms ease-in-out;
      transform-box: fill-box;
      transform-origin: center;
    }
    @keyframes dsb-float {
      0%, 100% { transform: translate3d(0, 0, 0); }
      50% { transform: translate3d(0, -4px, 0); }
    }
    @keyframes dsb-poke {
      0% { transform: scale(1, 1) translate3d(0, 0, 0); }
      22% { transform: scale(1.14, 0.86) translate3d(0, 4px, 0); }
      52% { transform: scale(0.93, 1.1) translate3d(0, -10px, 0) rotate(-4deg); }
      78% { transform: scale(1.04, 0.97) translate3d(0, 1px, 0) rotate(1.5deg); }
      100% { transform: scale(1, 1) translate3d(0, 0, 0); }
    }
    @keyframes dsb-blink {
      0%, 100% { transform: scaleY(1); }
      45% { transform: scaleY(0.14); }
    }
    @media (prefers-reduced-motion: reduce) {
      .mark-wrap-hero .mark-body { animation: none; }
    }
    .stage-center .mark-hero {
      margin: 0 auto 30px;
      display: flex;
      justify-content: center;
    }
    .mark-svg { display: block; position: relative; z-index: 1; }
    .mark-badge {
      position: absolute;
      right: -2px;
      bottom: 2px;
      z-index: 2;
      width: 24px;
      height: 24px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: #ffffff;
      border: 3px solid var(--bg);
    }
    .mark-badge-ok { background: var(--green); }
    .mark-badge-err { background: var(--danger); }
    h1 {
      margin: 0 0 8px;
      font-size: 26px;
      font-weight: 600;
      letter-spacing: -0.03em;
      line-height: 1.22;
    }
    .sub {
      margin: 0 0 32px;
      font-size: 15px;
      color: var(--ink-2);
      line-height: 1.55;
    }
    .sub strong { color: var(--ink); font-weight: 500; }
    .user-box {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 12px 14px;
      border-radius: 16px;
      background: var(--surface);
      margin-bottom: 20px;
      text-align: left;
    }
    .avatar {
      width: 38px;
      height: 38px;
      border-radius: 999px;
      object-fit: cover;
      background: var(--line);
      flex: 0 0 auto;
    }
    .user-meta { min-width: 0; flex: 1; }
    .user-name { font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .user-email { font-size: 12.5px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .scopes {
      margin: 0 0 24px;
      padding: 0 0 0 18px;
      font-size: 14px;
      color: var(--ink-2);
      text-align: left;
    }
    .scopes li { margin-bottom: 6px; }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .row { display: flex; gap: 10px; }
    .btn {
      position: relative;
      overflow: hidden;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-height: 48px;
      padding: 12px 24px;
      border-radius: 999px;
      border: 0;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
      text-decoration: none;
      cursor: pointer;
      transition: background-color 140ms ease, transform 140ms cubic-bezier(0.22, 1.4, 0.36, 1), box-shadow 180ms ease;
    }
    .btn:active { transform: scale(0.965); }
    .btn-primary {
      background: var(--btn-bg);
      color: var(--btn-ink);
    }
    .btn-primary:hover {
      background: var(--btn-hover);
    }
    .btn-handoff {
      width: auto;
      min-width: 172px;
      min-height: 46px;
      padding: 0 28px;
      margin: 0 auto;
      border-radius: 999px;
      background: var(--md-primary);
      color: var(--md-on-primary);
      font-weight: 500;
      letter-spacing: 0.005em;
      box-shadow: none;
      transition: box-shadow 160ms cubic-bezier(0.2, 0, 0, 1), transform 140ms cubic-bezier(0.2, 0, 0, 1);
    }
    .btn-handoff::before {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: inherit;
      background: var(--md-on-primary);
      opacity: 0;
      transition: opacity 160ms cubic-bezier(0.2, 0, 0, 1);
      pointer-events: none;
    }
    .btn-handoff:hover {
      background: var(--md-primary);
      box-shadow: var(--md-elev-1);
    }
    .btn-handoff:hover::before {
      opacity: 0.08;
    }
    .btn-handoff:focus-visible {
      outline: 2px solid var(--md-primary);
      outline-offset: 3px;
    }
    .btn-handoff:focus-visible::before {
      opacity: 0.12;
    }
    .btn-handoff:active {
      box-shadow: none;
      transform: scale(0.98);
    }
    .btn-handoff:active::before {
      opacity: 0.12;
    }
    .btn-label {
      position: relative;
      z-index: 1;
    }
    .md-ripple {
      position: absolute;
      border-radius: 50%;
      background: var(--md-on-primary);
      opacity: 0.2;
      transform: scale(0);
      animation: md-ripple 480ms cubic-bezier(0.2, 0, 0, 1) forwards;
      pointer-events: none;
    }
    @keyframes md-ripple {
      0% { transform: scale(0); opacity: 0.22; }
      70% { opacity: 0.12; }
      100% { transform: scale(1); opacity: 0; }
    }
    @media (prefers-reduced-motion: reduce) {
      .btn-handoff { transition: box-shadow 160ms ease; }
      .btn-handoff:active { transform: none; }
      .md-ripple { display: none; }
    }
    .btn-secondary {
      background: var(--surface);
      color: var(--ink);
    }
    .btn-secondary:hover { background: var(--surface-hover); }
    .link-btn {
      background: none;
      border: 0;
      color: var(--ink-2);
      font-size: 13.5px;
      padding: 8px 0 0;
      cursor: pointer;
      text-decoration: none;
    }
    .link-btn:hover { color: var(--ink); text-decoration: underline; }
    .footer-note {
      margin: 20px 0 0;
      font-size: 12.5px;
      color: var(--ink-3);
      line-height: 1.5;
    }
    .err-code {
      display: inline-block;
      margin-top: 18px;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--surface);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
      color: var(--ink-2);
    }
    .fallback {
      margin-top: 26px;
      text-align: center;
    }
    .fallback summary {
      list-style: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      font-size: 13.5px;
      font-weight: 500;
      color: var(--ink-2);
      cursor: pointer;
      user-select: none;
      -webkit-user-select: none;
      padding: 6px 12px;
      border-radius: 999px;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .fallback summary::-webkit-details-marker { display: none; }
    .fallback summary:hover { color: var(--ink); background: var(--surface); }
    .fallback-chevron {
      width: 14px;
      height: 14px;
      flex: 0 0 auto;
      color: var(--ink-3);
      transition: transform 160ms ease;
    }
    .fallback[open] .fallback-chevron { transform: rotate(180deg); }
    .fallback-body {
      margin-top: 14px;
      padding: 16px;
      border-radius: 18px;
      background: var(--surface);
      text-align: left;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .fallback-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .callback-hint {
      margin: 0;
      font-size: 13px;
      color: var(--ink-2);
      line-height: 1.45;
    }
    .copy-pill {
      flex: 0 0 auto;
      border: 0;
      border-radius: 999px;
      padding: 6px 13px;
      background: var(--btn-bg);
      color: var(--btn-ink);
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 140ms ease, transform 120ms ease;
    }
    .copy-pill:hover { background: var(--btn-hover); }
    .copy-pill:active { transform: scale(0.95); }
    .copy-pill.is-copied { background: var(--green); color: #ffffff; }
    .callback-box {
      width: 100%;
      resize: none;
      padding: 10px 12px;
      border-radius: 12px;
      border: 0;
      background: var(--bg);
      color: var(--ink-2);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 16px;
      letter-spacing: -0.02em;
      line-height: 1.4;
      word-break: break-all;
      scrollbar-width: none;
      user-select: all;
      -webkit-user-select: all;
      outline: none;
    }
    .callback-box::-webkit-scrollbar { display: none; }
    .callback-box:focus { box-shadow: 0 0 0 2px var(--accent); color: var(--ink); }
    .callback-meta {
      margin: 0;
      font-size: 12px;
      color: var(--ink-3);
      line-height: 1.45;
    }
  </style>
</head>
<body>
  ${safeNonce ? '<canvas id="dsb-fx" class="fx-canvas" aria-hidden="true"></canvas>' : ''}
  <main class="stage${centered ? ' stage-center' : ''}"${okState ? ' data-ok="1"' : ''}>
    ${showBrandRow ? `<div class="brand-row">${renderBrandMark({ size: 26 })}<span>DS Bot</span></div>` : ''}
    ${bodyHtml}
  </main>
  ${safeNonce ? `<script nonce="${safeNonce}">${HANDOFF_INTERACTIVE_SCRIPT}</script>` : ''}
</body>
</html>`
}

function renderScopeList(scopes) {
  const items = scopes.map((scope) => {
    const label = SCOPE_DESCRIPTIONS[scope] ?? scope
    return `<li>${escapeHtml(label)}</li>`
  }).join('')
  return `<ul class="scopes">${items}</ul>`
}

export function renderProviderChooserPage({ client, redirectHost, scopes, providers, txId, csrfToken }) {
  const providerButtons = providers.length > 0
    ? providers.map((provider) => (
      `<a class="btn btn-primary" href="/oauth2/login/${encodeURIComponent(provider.id)}?tx=${encodeURIComponent(txId)}">Continue with ${escapeHtml(provider.label)}</a>`
    )).join('')
    : '<p class="sub">No sign-in providers are currently configured.</p>'

  const body = `
    <h1>Sign in to DS Bot</h1>
    <p class="sub">To continue to <strong>${escapeHtml(client.name)}</strong> (${escapeHtml(redirectHost)}), sign in with your DS Bot account.</p>
    ${renderScopeList(scopes)}
    <div class="stack">
      ${providerButtons}
      <form method="POST" action="/oauth2/authorize">
        <input type="hidden" name="tx" value="${escapeHtml(txId)}">
        <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
        <button class="btn btn-secondary" type="submit" name="decision" value="deny">Cancel</button>
      </form>
    </div>
    <p class="footer-note">You will return to ${escapeHtml(redirectHost)} after authorizing.</p>
  `
  return pageShell('Sign in', body)
}

export function renderConsentPage({ client, redirectHost, scopes, user, txId, csrfToken }) {
  const displayName = user.displayName || 'DS Bot User'
  const secondary = user.email || (user.providers?.length ? `Signed in with ${user.providers.join(', ')}` : user.id)
  const avatarHtml = user.avatarUrl
    ? `<img class="avatar" src="${escapeHtml(user.avatarUrl)}" alt="">`
    : '<div class="avatar" aria-hidden="true"></div>'

  const body = `
    <h1>Authorize ${escapeHtml(client.name)}</h1>
    <p class="sub"><strong>${escapeHtml(client.name)}</strong> (${escapeHtml(redirectHost)}) wants to access your DS Bot account.</p>
    <div class="user-box">
      ${avatarHtml}
      <div class="user-meta">
        <div class="user-name">${escapeHtml(displayName)}</div>
        <div class="user-email">${escapeHtml(secondary)}</div>
      </div>
    </div>
    ${renderScopeList(scopes)}
    <form method="POST" action="/oauth2/authorize" class="stack">
      <input type="hidden" name="tx" value="${escapeHtml(txId)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <div class="row">
        <button class="btn btn-secondary" type="submit" name="decision" value="deny">Deny</button>
        <button class="btn btn-primary" type="submit" name="decision" value="allow">Allow</button>
      </div>
      <button class="link-btn" type="submit" name="decision" value="switch_account">Use a different account</button>
    </form>
    <p class="footer-note">Redirect target: ${escapeHtml(redirectHost)}</p>
  `
  return pageShell(`Authorize ${client.name}`, body)
}

export function renderErrorPage({ title = 'Authorization error', message, code, lang = 'en' }) {
  const body = `
    <div class="mark-hero">${renderBrandMark({ size: 72, badge: 'err', hero: true })}</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(message)}</p>
    ${code ? `<span class="err-code">${escapeHtml(code)}</span>` : ''}
  `
  return pageShell(title, body, { lang, centered: true, showBrandRow: false })
}

const ALLOWED_HANDOFF_SCHEME_RE = /^[a-z][a-z0-9+.-]*:$/
const BLOCKED_HANDOFF_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'http:'])

function isSafeHandoffUrl(raw, allowedPrefix = 'dsbot://') {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  try {
    const parsed = new URL(raw)
    const proto = parsed.protocol.toLowerCase()
    if (!ALLOWED_HANDOFF_SCHEME_RE.test(proto) || BLOCKED_HANDOFF_SCHEMES.has(proto)) return false
    if (proto === 'dsbot:') return true
    if (typeof allowedPrefix === 'string' && allowedPrefix !== '') {
      const prefixParsed = new URL(allowedPrefix)
      const prefixProto = prefixParsed.protocol.toLowerCase()
      return !BLOCKED_HANDOFF_SCHEMES.has(prefixProto)
        && proto === prefixProto
        && parsed.host.toLowerCase() === prefixParsed.host.toLowerCase()
        && parsed.pathname === prefixParsed.pathname
    }
    return false
  } catch {
    return false
  }
}

export function renderMobileHandoffPage({ ok, targetUrl, allowedRedirectUri = '', providerLabel = '', errorCode = '', lang = 'en', scriptNonce = null }) {
  const zh = lang === 'zh'
  const safeTarget = isSafeHandoffUrl(targetUrl, allowedRedirectUri || 'dsbot://') ? escapeHtml(targetUrl) : ''
  const interactive = typeof scriptNonce === 'string' && NONCE_RE.test(scriptNonce)
  const localizedProvider = zh && providerLabel === 'Zhihu' ? '知乎' : providerLabel
  if (ok && safeTarget) {
    const title = zh ? '登录已完成' : 'Sign-in complete'
    const sub = zh
      ? (localizedProvider ? `已通过 <strong>${escapeHtml(localizedProvider)}</strong> 验证` : '身份验证已通过')
      : (localizedProvider ? `Signed in with <strong>${escapeHtml(localizedProvider)}</strong>` : 'Your account is verified')
    const openLabel = zh ? '打开 DS Bot' : 'Open DS Bot'
    const fallbackTitle = zh ? '无法跳转？鸿蒙 / 卓易通手动完成' : "Didn't open? Copy callback link"
    const fallbackHint = zh
      ? '复制后切回 DS Bot 粘贴即可'
      : 'Copy and paste back into DS Bot.'
    const copyLabel = zh ? '复制链接' : 'Copy link'
    const copiedLabel = zh ? '已复制 ✓' : 'Copied ✓'
    const copyAria = zh ? 'DS Bot 登录回调链接' : 'DS Bot sign-in callback link'
    const footer = zh
      ? '一次性链接，2 分钟内有效，仅限本机使用。'
      : 'One-time link · expires in 2 minutes · only works on this device.'
    const chevron = '<svg class="fallback-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>'
    const body = `
      <div class="mark-hero">${renderBrandMark({ size: 76, badge: 'ok', hero: true, interactive })}</div>
      <h1>${escapeHtml(title)}</h1>
      <p class="sub">${sub}</p>
      <a class="btn btn-primary btn-handoff" href="${safeTarget}" target="_blank" rel="noopener noreferrer"><span class="btn-label">${escapeHtml(openLabel)}</span></a>
      <details class="fallback">
        <summary><span>${escapeHtml(fallbackTitle)}</span>${chevron}</summary>
        <div class="fallback-body">
          <div class="fallback-head">
            <p class="callback-hint">${escapeHtml(fallbackHint)}</p>
            <button id="dsb-copy-btn" class="copy-pill" type="button" hidden data-done="${escapeHtml(copiedLabel)}">${escapeHtml(copyLabel)}</button>
          </div>
          <textarea id="dsb-callback-box" class="callback-box" readonly rows="4" aria-label="${escapeHtml(copyAria)}">${safeTarget}</textarea>
          <p class="callback-meta">${escapeHtml(footer)}</p>
        </div>
      </details>
    `
    return pageShell(title, body, { lang, centered: true, showBrandRow: false, scriptNonce, okState: true })
  }

  const title = errorCode === 'access_denied'
    ? (zh ? '已取消登录' : 'Sign-in cancelled')
    : errorCode === 'expired_state'
      ? (zh ? '登录已过期' : 'Sign-in expired')
      : (zh ? '登录失败' : 'Sign-in failed')
  const message = errorCode === 'access_denied'
    ? (zh ? '已取消本次授权，可返回 DS Bot 重试。' : 'Authorization was cancelled. Return to DS Bot to try again.')
    : errorCode === 'expired_state'
      ? (zh ? '本次登录已过期，请返回 DS Bot 重新发起。' : 'This sign-in session expired. Return to DS Bot and try again.')
      : (zh ? '未能完成登录，请返回 DS Bot 重试。' : 'Could not complete sign-in. Return to DS Bot and try again.')
  const returnLabel = zh ? '返回 DS Bot' : 'Return to DS Bot'
  const body = `
    <div class="mark-hero">${renderBrandMark({ size: 76, badge: 'err', hero: true, interactive })}</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(message)}</p>
    ${safeTarget ? `<a class="btn btn-secondary" href="${safeTarget}" target="_blank" rel="noopener noreferrer">${escapeHtml(returnLabel)}</a>` : ''}
    ${errorCode ? `<span class="err-code">${escapeHtml(errorCode)}</span>` : ''}
  `
  return pageShell(title, body, { lang, centered: true, showBrandRow: false, scriptNonce })
}
