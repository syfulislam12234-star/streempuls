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
      const amplitude = Math.min(height * 0.2, 170);
      const edgePadding = 80;
      const currentPhase = phase + targetPhase * 0.18;
      const curve = (verticalOffset = 0) => {
        context.beginPath();
        for (let step = 0; step <= 80; step += 1) {
          const progress = step / 80;
          const x = (width + edgePadding * 2) * progress - edgePadding + offsetX;
          const y = centerY + amplitude * Math.sin((progress - 0.5) * Math.PI * 1.15 + currentPhase) + verticalOffset;
          if (step === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
        }
      };
      const gradient = context.createLinearGradient(0, 0, width, height * 0.3);
      gradient.addColorStop(0, 'rgba(105, 43, 220, 0.08)');
      gradient.addColorStop(0.28, 'rgba(139, 48, 255, 0.48)');
      gradient.addColorStop(0.53, 'rgba(42, 101, 255, 0.56)');
      gradient.addColorStop(0.76, 'rgba(221, 48, 196, 0.5)');
      gradient.addColorStop(1, 'rgba(113, 53, 230, 0.08)');

      context.save();
      context.globalCompositeOperation = 'screen';
      curve();
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.lineWidth = Math.max(34, Math.min(70, width * 0.055));
      context.strokeStyle = gradient;
      context.shadowColor = 'rgba(126, 63, 255, 0.42)';
      context.shadowBlur = 42;
      context.stroke();

      curve();
      context.lineWidth = Math.max(12, Math.min(27, width * 0.022));
      context.strokeStyle = gradient;
      context.shadowColor = 'rgba(80, 121, 255, 0.38)';
      context.shadowBlur = 18;
      context.stroke();

      curve(-5);
      context.lineWidth = 1.5;
      context.strokeStyle = 'rgba(231, 222, 255, 0.62)';
      context.shadowColor = 'rgba(209, 190, 255, 0.72)';
      context.shadowBlur = 8;
      context.stroke();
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