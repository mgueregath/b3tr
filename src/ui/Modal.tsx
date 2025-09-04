import React, { ReactNode } from "react";
import ReactDOM from "react-dom";

type ModalProps = {
  isOpen: boolean;
  title?: string;
  children: ReactNode;
  onClose: () => void;
};

export default function Modal({ isOpen, title, children, onClose }: ModalProps) {
  if (!isOpen) return null;

  return ReactDOM.createPortal(
    <div className="modal-overlay">
      <div className="modal-content">
        {title && <h2>{title}</h2>}
        <div className="modal-body">{children}</div>
        <div className="modal-actions">
          {/* <button onClick={onClose}>Cerrar</button>  */}
        </div>
      </div>
    </div>,
    document.body
  );
}
