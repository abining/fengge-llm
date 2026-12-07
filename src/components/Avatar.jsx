import { useEffect, useRef, useState } from 'react';

export function Avatar({ size = 32, animated = true }) {
  const element = useRef(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const eyes = animated && size >= 48;
  useEffect(() => {
    if (!eyes || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let frame;
    const move = event => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!element.current) return;
        const box = element.current.getBoundingClientRect();
        const dx = (event.clientX - box.left - box.width / 2) / box.width;
        const dy = (event.clientY - box.top - box.height / 2) / box.height;
        const scale = Math.max(1, Math.hypot(dx, dy));
        setOffset({ x: dx / scale * size * 0.032, y: dy / scale * size * 0.024 });
      });
    };
    const reset = () => setOffset({ x: 0, y: 0 });
    window.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('blur', reset);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('pointermove', move); window.removeEventListener('blur', reset); };
  }, [eyes, size]);
  return <span className="avatar" style={{ width: size, height: size }} ref={element} aria-label="AI 旅人头像">
    <img src="/assets/avatar.svg" alt="AI 旅人头像" draggable="false" />
  </span>;
}
