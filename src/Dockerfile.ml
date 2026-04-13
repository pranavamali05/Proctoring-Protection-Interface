# Use the lightweight Python image
FROM python:3.10-slim

# Install Data Science AND Machine Learning libraries
RUN pip install --no-cache-dir pandas matplotlib seaborn numpy scikit-learn

# Set the default command
CMD ["python", "-i", "-u", "-q"]