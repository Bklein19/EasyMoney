import { useLayoutEffect, useRef } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import Button from './Button';
import './Modal.css';

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
  footer?: ReactNode;
  maxWidth?: string;
  className?: string;
}

// Detail dialogs can be opened from another report or dialog. Only the top
// layer should accept input, and closing it should restore the point of entry.
const layers: HTMLDivElement[] = [];
function updateLayers() {
  const root = document.getElementById('root');
  if (root) root.inert = layers.length > 0;
  for (const layer of layers) layer.inert = layer !== layers.at(-1);
}

const Modal = ({
  isOpen,
  onClose,
  title,
  children,
  footer,
  maxWidth = '520px',
  className = '',
}: ModalProps) => {
  const modalRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const layer = modalRef.current;
    if (!isOpen || !layer) return;
    const trigger = document.activeElement;
    layers.push(layer);
    updateLayers();
    if (!layer.contains(document.activeElement)) layer.focus({ preventScroll: true });
    return () => {
      const wasTop = layers.at(-1) === layer;
      layers.splice(layers.indexOf(layer), 1);
      updateLayers();
      if (wasTop && trigger instanceof HTMLElement && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleOverlayClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  const content = (
    <div
      className="modal-overlay"
      ref={modalRef}
      tabIndex={-1}
      onClick={handleOverlayClick}
      aria-modal="true"
      aria-label={title}
      role="dialog"
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          layers.at(-1) === event.currentTarget
        ) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className={`modal-container ${className}`} style={{ maxWidth }}>
        {title && (
          <div className="modal-header">
            <h2 className="modal-title">{title}</h2>
            <Button variant="ghost" iconOnly onClick={onClose} aria-label="Close modal">
              <X size={20} />
            </Button>
          </div>
        )}
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
};

export default Modal;
