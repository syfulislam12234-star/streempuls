import React, { useEffect, useRef } from 'react';

const MAX_DPR = 1.5;

export const SilkWaveBackground: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d', { alpha: true });
    if (!canvas || !context) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const touchOnly = window.matchMedia('(hover: none), (pointer: coarse)');
    let width = 0;
    let height = 0;
    let frameId = 0;
    let lastTime = 0;
    let phase = 0;
    let targetPhase = 0;
    let offsetX = 0;
    let offsetY = 0;
    let targetOffsetX = 0;
    let targetOffsetY = 0;

    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      width = Math.max(1, bounds.width);
      height = Math.max(1, bounds.height);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw();
    };

    const draw = () => {
      if (!width || !height) return;
      context.clearRect(0, 0, width, height);

      const centerY = height * (0.52 + offsetY / height);
      const amplitude = Math.min(height * 0.24, 190);
      const bandHalfWidth = Math.max(56, Math.min(100, height * 0.12));
      const edgePadding = 140;
      const currentPhase = phase + targetPhase * 0.18;
      const curveY = (progress: number) => centerY + amplitude * Math.sin((progress - 0.5) * Math.PI * 1.15 + currentPhase);
      const band = () => {
        context.beginPath();
        for (let step = 0; step <= 80; step += 1) {
          const progress = step / 80;
          const x = (width + edgePadding * 2) * progress - edgePadding + offsetX;
          const y = curveY(progress) - bandHalfWidth;
          if (step === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
        }
        for (let step = 80; step >= 0; step -= 1) {
          const progress = step / 80;
          const x = (width + edgePadding * 2) * progress - edgePadding + offsetX;
          context.lineTo(x, curveY(progress) + bandHalfWidth);
        }
        context.closePath();
      };
      const gradient = context.createLinearGradient(0, centerY - bandHalfWidth, 0, centerY + bandHalfWidth);
      gradient.addColorStop(0, 'rgba(52, 35, 106, 0)');
      gradient.addColorStop(0.12, 'rgba(91, 48, 164, 0.1)');
      gradient.addColorStop(0.3, 'rgba(126, 62, 196, 0.23)');
      gradient.addColorStop(0.47, 'rgba(101, 67, 190, 0.3)');
      gradient.addColorStop(0.58, 'rgba(71, 91, 184, 0.22)');
      gradient.addColorStop(0.76, 'rgba(153, 55, 166, 0.28)');
      gradient.addColorStop(0.9, 'rgba(112, 51, 162, 0.15)');
      gradient.addColorStop(1, 'rgba(52, 35, 106, 0)');

      const edgeFade = context.createLinearGradient(0, 0, width, 0);
      edgeFade.addColorStop(0, 'rgba(0, 0, 0, 0)');
      edgeFade.addColorStop(0.12, 'rgba(0, 0, 0, 1)');
      edgeFade.addColorStop(0.88, 'rgba(0, 0, 0, 1)');
      edgeFade.addColorStop(1, 'rgba(0, 0, 0, 0)');
      const verticalFade = context.createLinearGradient(0, 0, 0, height);
      verticalFade.addColorStop(0, 'rgba(0, 0, 0, 0)');
      verticalFade.addColorStop(0.16, 'rgba(0, 0, 0, 1)');
      verticalFade.addColorStop(0.84, 'rgba(0, 0, 0, 1)');
      verticalFade.addColorStop(1, 'rgba(0, 0, 0, 0)');

      context.save();
      context.globalCompositeOperation = 'source-over';
      context.globalAlpha = 0.94;
      band();
      context.fillStyle = gradient;
      context.shadowColor = 'rgba(105, 66, 190, 0.3)';
      context.shadowBlur = 68;
      context.fill();
      context.globalCompositeOperation = 'destination-in';
      context.shadowBlur = 0;
      context.fillStyle = edgeFade;
      context.fillRect(0, 0, width, height);
      context.globalCompositeOperation = 'destination-in';
      context.fillStyle = verticalFade;
      context.fillRect(0, 0, width, height);
      context.restore();

    };

    const animate = (time: number) => {
      draw();
      const delta = lastTime ? Math.min(time - lastTime, 40) : 16;
      lastTime = time;
      phase += delta * 0.00012;
      targetPhase += (targetOffsetY * 0.00045 - targetPhase) * 0.035;
      offsetX += (targetOffsetX - offsetX) * 0.035;
      offsetY += (targetOffsetY - offsetY) * 0.035;
      frameId = window.requestAnimationFrame(animate);
    };

    const onPointerMove = (event: PointerEvent) => {
      const bounds = canvas.getBoundingClientRect();
      const x = (event.clientX - bounds.left) / Math.max(1, bounds.width);
      const y = (event.clientY - bounds.top) / Math.max(1, bounds.height);
      targetOffsetX = Math.max(-18, Math.min(18, (x - 0.5) * 30));
      targetOffsetY = Math.max(-14, Math.min(14, (y - 0.5) * 22));
    };

    const startAnimation = () => {
      window.cancelAnimationFrame(frameId);
      lastTime = 0;
      if (reducedMotion.matches || touchOnly.matches) {
        targetOffsetX = 0;
        targetOffsetY = 0;
        phase = 0;
        draw();
        return;
      }
      draw();
      frameId = window.requestAnimationFrame(animate);
    };

    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    reducedMotion.addEventListener('change', startAnimation);
    touchOnly.addEventListener('change', startAnimation);
    resize();
    startAnimation();

    return () => {
      window.cancelAnimationFrame(frameId);
      observer.disconnect();
      window.removeEventListener('pointermove', onPointerMove);
      reducedMotion.removeEventListener('change', startAnimation);
      touchOnly.removeEventListener('change', startAnimation);
    };
  }, []);

  return <canvas ref={canvasRef} aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 h-full w-full" />;
};