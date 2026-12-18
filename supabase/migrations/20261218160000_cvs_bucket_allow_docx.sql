-- El bucket `cvs` solo aceptaba PDF, pero la carga del admin y el envío
-- público aceptan también Word (.docx). Ya aplicado en producción vía la API
-- de Storage; esta migración deja el cambio registrado y es idempotente.
update storage.buckets
set allowed_mime_types = array[
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ],
    file_size_limit = 5242880
where id = 'cvs';
